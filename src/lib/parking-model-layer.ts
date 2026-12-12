import {
  parkingVertexShader,
  parkingShadowPlane,
  parkingFragmentShader,
} from './parking-model-shaders';
import { parkingVertexStride as stride } from './parking-model-mesh';
import { parkingShadowCell } from './parking-model-catalog';
import {
  createParkingSurfaceTexture,
  parkingSurfaceMapFilename,
  parkingSurfaceMapZoom,
  uploadParkingSurfaceMap,
} from './parking-surface-map';
import {
  MercatorCoordinate,
  type Map,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
} from 'maplibre-gl';
import {
  createParkingMesh,
  getParkingModelMinZoom,
  getParkingModelScale,
  type ParkingMesh,
  type ParkingModel,
} from './parking-models';

import {
  placeParkingModels,
  offsetModelLocation,
  placeModelButtons,
  type ModelBounds,
  type ModelOffset,
  type ModelPlacement,
} from './parking-model-placement';

export type ParkingModelDisplay = {
  longitude: number;
  latitude: number;
  height: number;
  ground: { x: number; y: number };
  anchor: { x: number; y: number };
  bounds: ModelBounds;
  offset: ModelOffset;
  buttonOffset: [number, number];
  groupId: string;
  members: string[];
  neutral: boolean;
};

export const parkingModelsLayer = 'parking-models-3d';
const layers = new WeakMap<Map, ParkingLayer>();
type MeshBounds = { min: number[]; max: number[] };
type GpuSurface = {
  buffer: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  vertices: Float32Array;
};
type GpuMesh = {
  shadowCell: number;
  shadowPlane: ReturnType<typeof parkingShadowPlane>;
  opaque: GpuSurface;
  glass: GpuSurface | null;
  shadow: GpuSurface | null;
};
// Keep XYZ as floats for precise picking. WebGL can expand the signed normals,
// finish index and RGBA directly from two more words (20 bytes total, was 44).
const packedStride = 5;
function uploadSurface(
  gl: WebGL2RenderingContext,
  data: Float32Array,
): GpuSurface {
  const vertices = new Float32Array((data.length / stride) * packedStride);
  const bytes = new Uint8ClampedArray(vertices.buffer);
  const normals = new Int8Array(vertices.buffer);
  for (let i = 0, j = 0; i < data.length; i += stride, j += packedStride) {
    for (let k = 0; k < 3; k++) {
      vertices[j + k] = data[i + k];
      normals[j * 4 + 12 + k] = Math.round(data[i + 3 + k] * 127);
    }
    bytes[j * 4 + 15] = data[i + 10];
    for (let k = 0; k < 4; k++) bytes[j * 4 + 16 + k] = data[i + 6 + k] * 255;
  }
  const vao = gl.createVertexArray()!;
  const buffer = gl.createBuffer()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  for (let i = 0; i < 4; i++) gl.enableVertexAttribArray(i);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, packedStride * 4, 0);
  gl.vertexAttribPointer(1, 3, gl.BYTE, true, packedStride * 4, 12);
  gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, packedStride * 4, 16);
  gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, false, packedStride * 4, 15);
  gl.bindVertexArray(null);
  return { buffer, vao, vertices };
}

function releaseMesh(gl: WebGL2RenderingContext, mesh: GpuMesh) {
  for (const surface of [mesh.opaque, mesh.glass, mesh.shadow]) {
    if (!surface) continue;
    gl.deleteVertexArray(surface.vao);
    gl.deleteBuffer(surface.buffer);
  }
}

const uniformNames = [
  'u_viewport',
  'u_satellite',
  'u_expand',
  'u_outline',
  'u_opacity',
  'u_view',
  'u_matrix',
  'u_surface',
  'u_surface_ready',
  'u_shadow_cell',
  'u_shadow_plane',
] as const;
type ShaderUniforms = Record<
  (typeof uniformNames)[number],
  WebGLUniformLocation | null
>;
function meshBounds(mesh: ParkingMesh): MeshBounds {
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (const data of [mesh.opaque, mesh.glass])
    for (let i = 0; i < data.length; i += stride)
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis], data[i + axis]);
        max[axis] = Math.max(max[axis], data[i + axis]);
      }
  return { min, max };
}
type PlacedMesh = {
  opacity: number;
  size: number;
  model: ParkingModel;
  gpu: GpuMesh;
  matrix: Float32Array;
  depth: number;
  bounds: { left: number; right: number; top: number; bottom: number };
};
/** Multiply in double precision before handing the local transform to WebGL.
 * Uploading global Mercator positions as floats makes thin tubes jitter. */
export function modelMatrix(
  matrix: ArrayLike<number>,
  origin: { x: number; y: number; z: number },
  scale: number,
  eastSlope = 0,
  northSlope = 0,
) {
  const result = new Float32Array(16);
  for (let row = 0; row < 4; row++) {
    // Fit the base and its shadow to the pavement. Uprights remain vertical.
    result[row] = (matrix[row] + matrix[8 + row] * eastSlope) * scale;
    result[4 + row] = (-matrix[4 + row] + matrix[8 + row] * northSlope) * scale;
    result[8 + row] = matrix[8 + row] * scale;
    result[12 + row] =
      matrix[row] * origin.x +
      matrix[4 + row] * origin.y +
      matrix[8 + row] * origin.z +
      matrix[12 + row];
  }
  return result;
}
function project(
  matrix: Float32Array,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
) {
  const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
  return {
    x:
      (((matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) / w + 1) *
        width) /
      2,
    y:
      ((1 - (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) / w) *
        height) /
      2,
    z: (matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]) / w,
    w,
  };
}
class ParkingLayer implements CustomLayerInterface {
  id = parkingModelsLayer;
  type = 'custom' as const;
  renderingMode = '3d' as const;
  private modelById = new globalThis.Map<string, ParkingModel>();
  set models(models: ParkingModel[]) {
    this.modelById.clear();
    for (const model of models) this.modelById.set(model.point.id, model);
  }
  satelliteContrast = false;
  trueScale = false;
  getVisibleArea?: () => ModelBounds;
  getControlBounds?: () => ModelBounds[];
  renderedCount = 0;
  display = new globalThis.Map<string, ParkingModelDisplay>();
  private layout: ModelPlacement[] = [];
  private layoutKey = '';
  private buttonOffsets = new globalThis.Map<string, [number, number]>();
  private geometryBounds = new globalThis.Map<string, MeshBounds>();
  destinationBadgeOffset(pointId: string) {
    const placed = this.placed.find(({ model }) => model.point.id === pointId);
    if (!placed) return null;
    const ground = project(
      placed.matrix,
      0,
      0,
      0,
      this.map.getCanvas().clientWidth,
      this.map.getCanvas().clientHeight,
    );
    return placed.bounds.top - ground.y - 12;
  }
  private map!: Map;
  private program: WebGLProgram | null = null;
  private uniforms: ShaderUniforms | null = null;
  private buffers = new globalThis.Map<string, GpuMesh>();
  private surfaceTexture: WebGLTexture | null = null;
  private surfaceImage: HTMLImageElement | null = null;
  private surfaceUploaded = false;
  private placed: PlacedMesh[] = [];
  private onCameraSettled = () => this.map.triggerRepaint();
  private retrySurfaceMap = () => {
    this.surfaceImage = null;
    this.map.triggerRepaint();
  };
  private onContextRestored = () => {
    // A restored context invalidates all handles. Rebuild lazily if MapLibre
    // retained this layer; style replacement instead removes and re-adds it.
    this.program = null;
    this.uniforms = null;
    this.buffers.clear();
    this.surfaceTexture = null;
    this.surfaceUploaded = false;
    this.map.triggerRepaint();
  };
  onAdd(map: Map) {
    this.map = map;
    map.on('moveend', this.onCameraSettled);
    map.on('resize', this.onCameraSettled);
    map.on('webglcontextrestored', this.onContextRestored);
  }
  private initialize(gl: WebGL2RenderingContext) {
    this.buffers.clear();
    const shader = (type: number, source: string) => {
      const value = gl.createShader(type)!;
      gl.shaderSource(value, source);
      gl.compileShader(value);
      if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) {
        const error = gl.getShaderInfoLog(value);
        gl.deleteShader(value);
        throw new Error(`Parking shader: ${error}`);
      }
      return value;
    };
    const vertex = shader(gl.VERTEX_SHADER, parkingVertexShader);
    const fragment = shader(gl.FRAGMENT_SHADER, parkingFragmentShader);
    this.program = gl.createProgram()!;
    gl.attachShader(this.program, vertex);
    gl.attachShader(this.program, fragment);
    gl.linkProgram(this.program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS))
      throw new Error('Parking shader could not link');
    this.uniforms = Object.fromEntries(
      uniformNames.map((name) => [
        name,
        gl.getUniformLocation(this.program!, name),
      ]),
    ) as ShaderUniforms;
  }
  private gpu(
    gl: WebGL2RenderingContext,
    model: ParkingModel,
    distant: boolean,
  ) {
    const { kind, covered, selected, standCount } = model;
    const contrast = this.satelliteContrast && distant;
    const key = `${kind}:${covered}:${standCount}:${selected}:${contrast}:${distant}`;
    const existing = this.buffers.get(key);
    if (existing) return existing;
    const mesh = createParkingMesh(kind, covered, selected, contrast, {
      standCount,
      distant,
    });
    const value = {
      shadowCell: parkingShadowCell(kind, covered, standCount),
      shadowPlane: parkingShadowPlane(kind, covered, standCount),
      opaque: uploadSurface(gl, mesh.opaque),
      glass: mesh.glass.length ? uploadSurface(gl, mesh.glass) : null,
      shadow: mesh.shadow.length ? uploadSurface(gl, mesh.shadow) : null,
    };
    this.buffers.set(key, value);
    return value;
  }
  private trimBuffers(gl: WebGL2RenderingContext) {
    // Retain a small working set when travelling across many fixture types.
    if (this.buffers.size <= 12) return;
    const visible = new Set(this.placed.map((p) => p.gpu));
    for (const [key, mesh] of this.buffers) {
      if (visible.has(mesh)) continue;
      releaseMesh(gl, mesh);
      this.buffers.delete(key);
      if (this.buffers.size <= 12) break;
    }
  }
  private bindSurfaceMap(gl: WebGL2RenderingContext) {
    if (!this.surfaceImage && this.map.getZoom() >= parkingSurfaceMapZoom) {
      const image = new Image();
      this.surfaceImage = image;
      image.onload = () => this.map.triggerRepaint();
      image.onerror = () => {
        window.addEventListener('online', this.retrySurfaceMap, { once: true });
      };
      image.src = `/textures/${parkingSurfaceMapFilename}`;
    }
    gl.activeTexture(gl.TEXTURE0);
    this.surfaceTexture ??= createParkingSurfaceTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.surfaceTexture);
    if (
      this.surfaceTexture &&
      !this.surfaceUploaded &&
      this.surfaceImage?.complete &&
      this.surfaceImage?.naturalWidth
    ) {
      uploadParkingSurfaceMap(gl, this.surfaceImage);
      this.surfaceUploaded = true;
    }
    gl.uniform1i(this.uniforms!.u_surface, 0);
    gl.uniform1i(this.uniforms!.u_surface_ready, Number(this.surfaceUploaded));
  }
  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput) {
    this.renderedCount = 0;
    this.placed = [];
    const zoom = this.map.getZoom();
    if (zoom < getParkingModelMinZoom(this.trueScale) || !this.modelById.size) {
      this.display.clear();
      this.layout = [];
      this.layoutKey = '';
      return;
    }
    // Compile only when there is something to draw. Context restoration
    // explicitly invalidates handles, avoiding a GPU validity query per frame.
    if (!this.program) this.initialize(gl);
    const scale = getParkingModelScale(this.trueScale, zoom);
    const width = this.map.getCanvas().clientWidth,
      height = this.map.getCanvas().clientHeight;
    const modelById = this.modelById;
    const positions = new globalThis.Map<
      string,
      ReturnType<typeof projectModel>
    >();
    const projectModel = (model: ParkingModel, offset: ModelOffset) => {
      const position = offsetModelLocation(
        model.point.longitude,
        model.point.latitude,
        offset,
      );
      const lngLat: [number, number] = [position.longitude, position.latitude];
      const elevation = this.map.queryTerrainElevation(lngLat);
      const origin = MercatorCoordinate.fromLngLat(lngLat, elevation ?? 0);
      // Sample at the footprint scale only when slopes can be seen. Ignore
      // missing DEM tiles or sharp drops at bridges and retaining walls.
      const slope = (east: number, north: number) => {
        if (elevation == null || zoom < parkingSurfaceMapZoom) return 0;
        const anchor = offsetModelLocation(lngLat[0], lngLat[1], {
          east,
          north,
        });
        const z = this.map.queryTerrainElevation([
          anchor.longitude,
          anchor.latitude,
        ]);
        const gradient = ((z ?? elevation) - elevation) / (east + north);
        return Math.abs(gradient) < 0.25 ? gradient : 0;
      };
      const matrix = modelMatrix(
        args.defaultProjectionData.mainMatrix,
        origin,
        origin.meterInMercatorCoordinateUnits() * scale,
        slope(1.5 * scale, 0),
        slope(0, 1.5 * scale),
      );
      const key = `${model.kind}:${model.covered}:${model.standCount}`;
      // Always reserve the selected outline too, so selection never moves neighbours.
      let extent = this.geometryBounds.get(key);
      if (!extent) {
        extent = meshBounds(
          createParkingMesh(model.kind, model.covered, true, false, {
            standCount: model.standCount,
          }),
        );
        this.geometryBounds.set(key, extent);
      }
      const ground = project(matrix, 0, 0, 0, width, height);
      // Reserve the satellite silhouette in both styles to avoid style-driven shuffling.
      const padding = this.trueScale ? 0 : 2;
      const bounds = {
        left: Infinity,
        right: -Infinity,
        top: Infinity,
        bottom: -Infinity,
      };
      for (let corner = 0; corner < 8; corner++) {
        const { x, y } = project(
          matrix,
          (corner & 1 ? extent.max : extent.min)[0],
          (corner & 2 ? extent.max : extent.min)[1],
          (corner & 4 ? extent.max : extent.min)[2],
          width,
          height,
        );
        bounds.left = Math.min(bounds.left, x - padding);
        bounds.right = Math.max(bounds.right, x + padding);
        bounds.top = Math.min(bounds.top, y - padding);
        bounds.bottom = Math.max(bounds.bottom, y + padding);
      }
      return {
        ...position,
        ground,
        bounds,
        matrix,
        height: extent.max[2] * scale,
      };
    };
    const projection = (id: string, offset: ModelOffset) => {
      const key = `${id}:${offset.east}:${offset.north}`;
      let value = positions.get(key);
      if (!value) {
        value = projectModel(modelById.get(id)!, offset);
        positions.set(key, value);
      }
      return value;
    };
    const zero = { east: 0, north: 0 };
    // During a gesture the collision solver keeps the previous layout. Only
    // reproject those placements, not every candidate in the parking chunk.
    const retainLayout = this.layout.length > 0 && this.map.isMoving();
    const ids: string[] = [];
    if (!retainLayout) {
      for (const id of modelById.keys()) {
        const { ground, bounds } = projection(id, zero);
        if (
          ground.w > 0 &&
          Object.values(bounds).every(Number.isFinite) &&
          ground.x >= -100 &&
          ground.y >= -100 &&
          ground.x <= width + 100 &&
          ground.y <= height + 100
        )
          ids.push(id);
      }
    }
    const visibleArea = () =>
      this.getVisibleArea?.() ?? {
        left: 0,
        right: width,
        top: 0,
        bottom: height,
      };
    // Reading the sheet rectangle forces style and layout on mobile.
    const area = retainLayout ? undefined : visibleArea();
    const center = this.map.getCenter();
    const key = !area
      ? this.layoutKey
      : JSON.stringify([
          width,
          height,
          area.left,
          area.right,
          area.top,
          area.bottom,
          center.lng,
          center.lat,
          zoom,
          scale,
          this.map.getPitch(),
          this.map.getBearing(),
          ids.map((id) => {
            const m = modelById.get(id)!;
            return [
              id,
              m.point.longitude,
              m.point.latitude,
              m.kind,
              m.covered,
              m.standCount,
            ];
          }),
        ]);
    const needsLayout = key !== this.layoutKey;
    if (needsLayout) {
      const previous = new globalThis.Map(
        this.layout
          .filter((p) => p.members.length === 1)
          .map((p) => [p.id, p.offset]),
      );
      // In the aerial view the actual fixtures stay put. Only their touch
      // controls are laid out in screen space when they would overlap.
      this.layout = this.trueScale
        ? ids.map((id) => ({ id, offset: zero, members: [id] }))
        : placeParkingModels({
            ids,
            previous,
            project: (id, offset) => projection(id, offset).bounds,
          });
      this.layoutKey = key;
      this.buttonOffsets.clear();
    }
    this.display.clear();
    for (const placement of this.layout) {
      const members = placement.members.filter((id) => modelById.has(id));
      if (!members.length) continue;
      const model = modelById.get(members[0])!;
      const position = projection(model.point.id, placement.offset);
      const neutral = members.some((id) => {
        const other = modelById.get(id)!;
        return (
          other.kind !== model.kind ||
          other.covered !== model.covered ||
          other.standCount !== model.standCount
        );
      });
      const size = Math.max(
        position.bounds.right - position.bounds.left,
        position.bounds.bottom - position.bounds.top,
      );
      const opacity = this.trueScale
        ? Math.min(1, Math.max(0, (size - 0.8) / 2.2))
        : 1;
      const { left, right, top, bottom } = position.bounds;
      if (
        !neutral &&
        opacity > 0 &&
        left <= width &&
        top <= height &&
        right >= 0 &&
        bottom >= 0
      ) {
        const selected = members.some((id) => modelById.get(id)!.selected);
        const rendered = { ...model, selected };
        this.placed.push({
          opacity,
          size,
          model: rendered,
          gpu: this.gpu(gl, rendered, size < 48),
          matrix: position.matrix,
          depth: position.ground.z,
          bounds: position.bounds,
        });
      }
      for (const [index, id] of members.entries()) {
        const anchor = projection(id, zero).ground;
        const preferredY = neutral
          ? 26
          : position.bounds.bottom - position.ground.y + 26;
        const columns = Math.min(4, members.length);
        const rowCount = Math.min(
          columns,
          members.length - Math.floor(index / columns) * columns,
        );
        const buttonOffset: [number, number] = [
          ((index % columns) - (rowCount - 1) / 2) * 46,
          preferredY + Math.floor(index / columns) * 46,
        ];
        this.display.set(id, {
          ...position,
          anchor,
          offset: placement.offset,
          buttonOffset,
          groupId: members[0],
          members,
          neutral,
        });
      }
    }
    if (
      needsLayout ||
      [...this.display.keys()].some((id) => !this.buttonOffsets.has(id))
    ) {
      this.buttonOffsets = placeModelButtons(
        [...this.display].map(([id, value]) => ({
          id,
          ground: value.ground,
          preferred: value.buttonOffset,
        })),
        this.placed.map((p) => p.bounds),
        area ?? visibleArea(),
        this.getControlBounds?.(),
      );
    }
    for (const [id, value] of this.display)
      value.buttonOffset = this.buttonOffsets.get(id) ?? value.buttonOffset;
    this.trimBuffers(gl);
    if (!this.placed.length) return;
    gl.useProgram(this.program);
    this.bindSurfaceMap(gl);
    const uniforms = this.uniforms!;
    gl.uniform2f(
      uniforms.u_viewport,
      gl.drawingBufferWidth,
      gl.drawingBufferHeight,
    );
    gl.uniform1i(uniforms.u_satellite, Number(this.satelliteContrast));
    const expandLocation = uniforms.u_expand;
    const outlineLocation = uniforms.u_outline;
    const pixelRatio = gl.drawingBufferWidth / Math.max(1, width);
    // Give subpixel tubes a little more body at the first model zooms.
    const outlineWidth =
      this.satelliteContrast && !this.trueScale
        ? Math.max(0, Math.min(0.9, (20 - zoom) * 0.38)) * pixelRatio
        : 0;
    const expansion =
      Math.max(0, Math.min(0.36, ((this.trueScale ? 20 : 19) - zoom) * 0.17)) *
      pixelRatio;
    // Preserve MapLibre's depth range, which reserves space for map layers.
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const bearing = (this.map.getBearing() * Math.PI) / 180,
      pitch = (this.map.getPitch() * Math.PI) / 180;
    gl.uniform3f(
      uniforms.u_view,
      -Math.sin(bearing) * Math.sin(pitch),
      -Math.cos(bearing) * Math.sin(pitch),
      Math.cos(pitch),
    );
    const matrixLocation = uniforms.u_matrix;
    const draw = (placed: PlacedMesh, part: keyof ParkingMesh) => {
      const surface = placed.gpu[part];
      if (!surface) return;
      const bakedShadow = part === 'shadow' && this.surfaceUploaded;
      if (bakedShadow) {
        gl.uniform1f(uniforms.u_shadow_cell, placed.gpu.shadowCell);
        gl.uniform4f(uniforms.u_shadow_plane, ...placed.gpu.shadowPlane);
      }
      gl.uniformMatrix4fv(matrixLocation, false, placed.matrix);
      gl.uniform1f(uniforms.u_opacity, placed.opacity);
      gl.bindVertexArray(surface.vao);
      gl.drawArrays(
        gl.TRIANGLES,
        0,
        bakedShadow ? 6 : surface.vertices.length / packedStride,
      );
    };
    if (this.trueScale || zoom >= parkingSurfaceMapZoom) {
      gl.depthMask(false);
      gl.uniform1i(outlineLocation, 0);
      gl.uniform1f(expandLocation, 0);
      for (const placed of this.placed)
        if (placed.size >= 14) draw(placed, 'shadow');
    }
    if (outlineWidth > 0) {
      // Paint the narrow silhouette first without writing depth, so the real
      // surfaces cover its interior. Glazing keeps its open, transparent shape.
      gl.depthMask(false);
      gl.uniform1i(outlineLocation, 1);
      gl.uniform1f(expandLocation, expansion + outlineWidth);
      for (const placed of this.placed) draw(placed, 'opaque');
    }
    gl.uniform1i(outlineLocation, 0);
    gl.uniform1f(expandLocation, expansion);
    gl.depthMask(true);
    for (const placed of this.placed) draw(placed, 'opaque');
    gl.uniform1f(expandLocation, 0);
    gl.depthMask(false);
    // Render glazing after all opaque fixtures, far to near, without hiding
    // stands behind a transparent surface in the shared depth buffer.
    for (const placed of this.placed
      .filter(({ gpu }) => gpu.glass)
      .sort((a, b) => b.depth - a.depth))
      draw(placed, 'glass');
    gl.depthMask(true);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.renderedCount = this.placed.length;
  }
  pick(point: { x: number; y: number }): string | null {
    let closest = Infinity,
      result: string | null = null;
    const width = this.map.getCanvas().clientWidth,
      height = this.map.getCanvas().clientHeight;
    for (const placed of this.placed) {
      if (
        point.x < placed.bounds.left ||
        point.x > placed.bounds.right ||
        point.y < placed.bounds.top ||
        point.y > placed.bounds.bottom
      )
        continue;
      for (const surface of [placed.gpu.opaque, placed.gpu.glass]) {
        if (!surface) continue;
        const data = surface.vertices;
        const vertex = (i: number) =>
          project(
            placed.matrix,
            data[i],
            data[i + 1],
            data[i + 2],
            width,
            height,
          );
        for (let i = 0; i < data.length; i += packedStride * 3) {
          const a = vertex(i),
            b = vertex(i + packedStride),
            c = vertex(i + 2 * packedStride);
          if (a.w <= 0 || b.w <= 0 || c.w <= 0) continue;
          if (
            point.x < Math.min(a.x, b.x, c.x) ||
            point.x > Math.max(a.x, b.x, c.x) ||
            point.y < Math.min(a.y, b.y, c.y) ||
            point.y > Math.max(a.y, b.y, c.y)
          )
            continue;
          const denominator =
            (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
          if (Math.abs(denominator) < 1e-8) continue;
          const u =
            ((b.y - c.y) * (point.x - c.x) + (c.x - b.x) * (point.y - c.y)) /
            denominator;
          const v =
            ((c.y - a.y) * (point.x - c.x) + (a.x - c.x) * (point.y - c.y)) /
            denominator;
          if (u < 0 || v < 0 || u + v > 1) continue;
          const depth = u * a.z + v * b.z + (1 - u - v) * c.z;
          if (depth < closest) {
            closest = depth;
            result = placed.model.point.id;
          }
        }
      }
    }
    return result;
  }
  onRemove(_map: Map, gl: WebGL2RenderingContext) {
    this.map.off('moveend', this.onCameraSettled);
    this.map.off('resize', this.onCameraSettled);
    this.map.off('webglcontextrestored', this.onContextRestored);
    if (this.surfaceImage) {
      this.surfaceImage.onload = null;
      this.surfaceImage.onerror = null;
      window.removeEventListener('online', this.retrySurfaceMap);
    }
    this.surfaceImage = null;
    gl.deleteTexture(this.surfaceTexture);
    this.surfaceTexture = null;
    this.surfaceUploaded = false;
    for (const value of this.buffers.values()) releaseMesh(gl, value);
    this.buffers.clear();
    this.placed = [];
    this.renderedCount = 0;
    gl.deleteProgram(this.program);
    this.program = null;
    this.uniforms = null;
  }
}
export function syncParkingModels(
  map: Map,
  models: ParkingModel[],
  satelliteContrast = false,
  getVisibleArea?: () => ModelBounds,
  trueScale = false,
  getControlBounds?: () => ModelBounds[],
) {
  let layer = layers.get(map);
  if (!map.getLayer(parkingModelsLayer)) {
    layer = new ParkingLayer();
    layers.set(map, layer);
    map.addLayer(layer);
  }
  layer!.models = models;
  layer!.getVisibleArea = getVisibleArea;
  layer!.satelliteContrast = satelliteContrast;
  layer!.trueScale = trueScale;
  layer!.getControlBounds = getControlBounds;
  map.triggerRepaint();
}
export const getParkingModelRenderCount = (map: Map) =>
  layers.get(map)?.renderedCount ?? 0;
export const getParkingModelBadgeOffset = (map: Map, pointId: string) =>
  layers.get(map)?.destinationBadgeOffset(pointId) ?? null;
export const pickParkingModel = (map: Map, point: { x: number; y: number }) =>
  layers.get(map)?.pick(point) ?? null;

export const getParkingModelDisplay = (map: Map, pointId: string) =>
  layers.get(map)?.display.get(pointId);
