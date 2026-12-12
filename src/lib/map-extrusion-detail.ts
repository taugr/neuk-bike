import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type GeoJSONFeature,
  type Map as LibreMap,
} from 'maplibre-gl';
import { createBuildingProgram } from './map-building-program';
import { cityMaterialPath, windowBaysShader } from './map-city-materials';
import { roofBands } from './map-roof-bands';
import { aerialBuildingsLayerId } from './map-satellite';
import { terrainSourceId } from './map-terrain';

// MapLibre supplies the extrusion, its colour, its roof and the depth buffer.
// Reuse its depth in one instanced draw for the visible walls and roof finish.
const layerId = 'neuk-extrusion-detail';
const detailStart = 16.25;
const tileZoom = 16;
const tileCount = 2 ** tileZoom;
const extent = 8192;
const maxInstances = 4096;
const stride = 12;
type Footprint = Pick<GeoJSONFeature, 'geometry' | 'properties'>;
const plain = new Set([
  'shed',
  'hut',
  'garage',
  'garages',
  'warehouse',
  'industrial',
  'church',
  'cathedral',
  'roof',
  'greenhouse',
  'bridge',
  'stadium',
  'hangar',
  'construction',
  'ruins',
  'silo',
  'tower',
  'parking',
]);

// Roof tags are sparse in vector tiles. Leave the height and shape to the
// native extrusion, even when the mapped finish is slate or ceramic tile.
function roofColour(properties: Footprint['properties'], variation: number) {
  const hex = properties['roof:colour'] ?? properties['roof:color'];
  if (typeof hex === 'string' && /^#[a-f0-9]{6}$/i.test(hex))
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  switch (properties['roof:material']) {
    case 'slate':
      return [0.31, 0.34, 0.37];
    case 'roof_tiles':
    case 'tile':
      return [0.65, 0.39, 0.28];
    case 'metal':
      return [0.56, 0.6, 0.63];
    case 'grass':
      return [0.4, 0.48, 0.31];
    default:
      return [0.44 + variation, 0.435 + variation, 0.415 + variation];
  }
}

export function extrusionSurfaces(
  features: readonly Footprint[],
  center: MercatorCoordinate,
  elevation: LibreMap['queryTerrainElevation'],
  data = new Float32Array(maxInstances * stride),
) {
  const tile = {
    x: Math.floor(center.x * tileCount),
    y: Math.floor(center.y * tileCount),
    z: tileZoom,
  };
  const metres =
    1 / (tileCount * extent * center.meterInMercatorCoordinateUnits());
  const seen = new Set<string>();
  const roofs = new Set<string>();
  let cursor = 0;
  // queryRenderedFeatures follows MapLibre's tile selection. Buffered vector
  // tiles can repeat a wall, which would otherwise darken with each copy.
  buildings: for (const { geometry, properties: p } of features.slice(0, 640)) {
    const height = p.render_height;
    if (
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height < 2.3 ||
      height > 110 ||
      p.render_min_height > 0 ||
      p.hide_3d === true ||
      plain.has(p.building) ||
      plain.has(p.class)
    )
      continue;
    const material = p.material ?? p['building:material'];
    const modern =
      material === 'glass' ||
      material === 'concrete' ||
      p.building === 'office' ||
      height > 26;
    const levels = Number(p['building:levels'] ?? p.levels);
    const floors =
      Number.isInteger(levels) &&
      height / levels >= 2.3 &&
      height / levels <= 4.5
        ? levels
        : Math.max(2, Math.round(height / (modern ? 3.38 : 3.06)));
    const mapped = !!(p.colour || p.color || p['building:colour'] || material);
    const polygons: number[][][][] =
      geometry.type === 'Polygon'
        ? [geometry.coordinates]
        : geometry.type === 'MultiPolygon'
          ? geometry.coordinates
          : [];
    for (const polygon of polygons) {
      // The terrain shader derives a shared elevation from the mean of the
      // original points of all rings, excluding the duplicate closing point.
      let sx = 0,
        sy = 0,
        count = 0;
      const rings = polygon.map((ring) =>
        ring.slice(0, -1).map(([lng, lat]) => {
          const { x, y } = MercatorCoordinate.fromLngLat([lng, lat]);
          sx += x;
          sy += y;
          count++;
          return {
            x: (x * tileCount - tile.x) * extent,
            y: (y * tileCount - tile.y) * extent,
          };
        }),
      );
      if (!count) continue;
      const centerX = sx / count,
        centerY = sy / count;
      const ground = elevation(
        new MercatorCoordinate(centerX, centerY).toLngLat(),
      );
      if (ground == null || !Number.isFinite(ground)) continue;
      // A stable per-building tint, independent of the current camera.
      const seed =
        Math.round(centerX * tileCount * extent) * 17 +
        Math.round(centerY * tileCount * extent) * 23;
      const variation = (seed % 37) / 210 - 0.085;
      for (const [index, ring] of rings.entries()) {
        const area = ring.reduce((sum, a, i) => {
          const b = ring[(i + 1) % ring.length];
          return sum + a.x * b.y - b.x * a.y;
        }, 0);
        const sign = Math.sign(area) * (index ? -1 : 1);
        if (!sign) continue;
        for (const [i, a] of ring.entries()) {
          const b = ring[(i + 1) % ring.length];
          const dx = b.x - a.x,
            dy = b.y - a.y;
          const length = Math.hypot(dx, dy),
            width = length * metres;
          if (width < 1.5 || width > 160) continue;
          const first = Math.round(a.x) + '/' + Math.round(a.y);
          const last = Math.round(b.x) + '/' + Math.round(b.y);
          const key =
            (first < last ? first + '/' + last : last + '/' + first) +
            '/' +
            height;
          if (seen.has(key)) continue;
          seen.add(key);
          const facing = (sign * (0.767 * dy - 0.642 * dx)) / length;
          const light =
            0.69 + 0.46 * Math.max(facing, 0) + 0.14 * Math.max(-facing, 0);
          // Negative light distinguishes a wall from an RGB roof instance.
          data.set(
            [
              a.x,
              a.y,
              b.x,
              b.y,
              ground,
              height,
              width,
              ((modern ? -1 : 1) * height) / floors,
              -light,
              mapped ? 0.28 : 0.72,
              material === 'brick' ? 1 : 0,
              variation,
            ],
            cursor,
          );
          cursor += stride;
          if (cursor === data.length) break buildings;
        }
      }
      // Bound band splitting on complex landmarks. Native roofs remain
      // visible there and when an entire footprint won't fit in the buffer.
      if (count > 48 || !rings[0]?.length) continue;
      const roofKey = [
        Math.round(centerX * tileCount * extent),
        Math.round(centerY * tileCount * extent),
        count,
        height,
      ].join('/');
      if (roofs.has(roofKey)) continue;
      roofs.add(roofKey);
      const bands = roofBands(rings);
      if (cursor + stride * bands.length > data.length) continue;
      const [red, green, blue] = roofColour(p, variation);
      for (const [a, b, c, d] of bands) {
        data.set(
          [
            a.x,
            a.y,
            b.x,
            b.y,
            d.x,
            d.y,
            c.x,
            c.y,
            red,
            green,
            blue,
            ground + height,
          ],
          cursor,
        );
        cursor += stride;
      }
      if (cursor === data.length) break buildings;
    }
  }
  return { tile, instances: data.subarray(0, cursor) };
}

const vertex = `#version 300 es
layout(location=0) in vec4 a_span;
layout(location=1) in vec4 a_shape;
layout(location=2) in vec4 a_finish;
uniform mat4 u_matrix;
out highp vec2 v_metres;
flat out vec4 v_face;
flat out vec4 v_finish;
void main(){
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 xy = mix(a_span.xy, a_span.zw, corner.x);
  float z;
  v_face = a_shape;
  v_finish = a_finish;
  if (a_finish.x<0.0) {
    float height = mix(-1.0,a_shape.y-0.08,corner.y);
    v_metres=vec2(corner.x*a_shape.z,height);
    z=a_shape.x+height;
  } else {
    xy=mix(xy,mix(a_shape.xy,a_shape.zw,corner.x),corner.y);
    // Whole repeats per tile keep the patina fixed across camera changes.
    v_metres=xy*(6.0/128.0);
    z=a_finish.w;
  }
  gl_Position=u_matrix*vec4(xy,z,1.0);
  // Native extrusion vertices use a different tile origin. Absorb the
  // rounding error at high pitch while retaining depth from nearer objects.
  gl_Position.z -= 0.000016 * gl_Position.w;
}`;

const fragment = `#version 300 es
precision mediump float;
in highp vec2 v_metres;
flat in vec4 v_face;
flat in vec4 v_finish;
uniform float u_detail;
uniform sampler2D u_surface;
out vec4 outColor;
${windowBaysShader}
void main() {
  if (v_finish.x>=0.0) {
    vec3 relief=texture(u_surface,v_metres/6.0).rgb-0.5;
    float weather=texture(u_surface,v_metres/24.0).b-0.5;
    vec3 colour=v_finish.rgb*(1.0+0.32*relief.b+0.44*weather+0.24*relief.g);
    float alpha=0.92*u_detail;
    outColor=vec4(colour*alpha,alpha);
    return;
  }
  bool modern=v_face.w<0.0;
  float eave=v_face.y-v_metres.y;
  float light=-v_finish.x;
  float brick=v_finish.z;
  vec3 base=mix(vec3(0.72,0.66,0.57),vec3(0.59,0.64,0.67),float(modern));
  base=mix(base,vec3(0.68,0.45,0.36),brick)+v_finish.w*0.65;
  vec2 scale=mix(vec2(6.9,5.65),vec2(2.0,1.44),brick);
  vec3 roughness=texture(u_surface,v_metres/scale).rgb-0.5;
  float weather=texture(u_surface,v_metres/vec2(5.6,18.0)).b-0.5;
  float damp=1.0-smoothstep(0.0,2.1,v_metres.y);
  float edge=1.0-smoothstep(0.1,0.62,eave);
  float grain=modern?roughness.b*0.23:roughness.r*0.96;
  vec3 stone=base*light*(1.0-0.43*damp-0.42*edge+grain+0.32*weather);
  vec4 front=vec4(stone,0.0);
  if (v_face.y>=5.5 && v_face.z>=5.2 && v_face.z<=100.0)
    front=cityBays(stone,v_metres,v_face.z,modern,light,eave,abs(v_face.w));
  float alpha=max(front.a,max(v_finish.y,max(damp,edge)*0.65))*u_detail;
  outColor=vec4(front.rgb*alpha,alpha);
}`;

export function addExtrusionDetail(map: LibreMap) {
  const layers = map.getStyle().layers;
  const index = layers.findIndex(({ id }) => id === aerialBuildingsLayerId);
  if (index < 0) return;
  let batch: ReturnType<typeof extrusionSurfaces> | undefined;
  let texture: WebGLTexture | null = null;
  let image: HTMLImageElement | undefined;
  const dataset = map.getContainer().dataset;
  let dirty = true,
    upload = false;
  let program: WebGLProgram | null | undefined;
  let vao: WebGLVertexArrayObject | null = null,
    buffer: WebGLBuffer | null = null;
  let matrix: WebGLUniformLocation | null = null,
    detail: WebGLUniformLocation | null = null;
  const invalidate = () => {
    dirty = true;
  };
  const sourceChanged = ({ sourceId }: { sourceId?: string }) => {
    if (sourceId === 'openmaptiles' || sourceId === terrainSourceId)
      invalidate();
  };
  const restore = () => {
    program = undefined;
    vao = buffer = texture = null;
    if (image) image.onload = null;
    image = undefined;
    upload = true;
    invalidate();
  };
  const refresh = () => {
    if (!dirty || !map.getLayer(aerialBuildingsLayerId)) return;
    dirty = false;
    const features =
      map.getZoom() > detailStart && map.getPitch()
        ? map.queryRenderedFeatures({ layers: [aerialBuildingsLayerId] })
        : [];
    if (!features.length) {
      batch = undefined;
      delete dataset.mapExtrusionSurfaces;
      return;
    }
    batch = extrusionSurfaces(
      features,
      MercatorCoordinate.fromLngLat(map.getCenter()),
      (position) => map.queryTerrainElevation(position),
      batch && new Float32Array(batch.instances.buffer),
    );
    if (!batch.instances.length) {
      delete dataset.mapExtrusionSurfaces;
      return;
    }
    upload = true;
    map.triggerRepaint();
  };
  const layer: CustomLayerInterface = {
    id: layerId,
    type: 'custom',
    renderingMode: '3d',
    onAdd() {
      map.on('moveend', invalidate);
      map.on('sourcedata', sourceChanged);
      map.on('idle', refresh);
      map.on('webglcontextrestored', restore);
    },
    render(gl, args) {
      const amount = Math.min(1, (map.getZoom() - detailStart) * 1.35);
      if (!batch?.instances.length || amount <= 0 || !map.getPitch()) return;
      if (program === undefined) {
        program = createBuildingProgram(gl, vertex, fragment);
        if (!program) return;
        vao = gl.createVertexArray();
        buffer = gl.createBuffer();
        texture = gl.createTexture();
        if (!vao || !buffer || !texture) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(
          gl.TEXTURE_2D,
          gl.TEXTURE_MIN_FILTER,
          gl.LINEAR_MIPMAP_LINEAR,
        );
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          1,
          1,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          new Uint8Array([128, 128, 128, 255]),
        );
        image = new Image();
        image.decoding = 'async';
        image.onload = () => map.triggerRepaint();
        image.src = cityMaterialPath;
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        for (let i = 0; i < 3; i++) {
          gl.enableVertexAttribArray(i);
          gl.vertexAttribPointer(i, 4, gl.FLOAT, false, stride * 4, i * 16);
          gl.vertexAttribDivisor(i, 1);
        }
        matrix = gl.getUniformLocation(program, 'u_matrix');
        detail = gl.getUniformLocation(program, 'u_detail');
      }
      if (!program || !vao || !buffer || !texture) return;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (image?.complete && image.naturalWidth) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          image,
        );
        gl.generateMipmap(gl.TEXTURE_2D);
        image = undefined;
      }
      gl.bindVertexArray(vao);
      if (upload) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, batch.instances, gl.STATIC_DRAW);
        dataset.mapExtrusionSurfaces = String(batch.instances.length / stride);
        upload = false;
      }
      gl.useProgram(program);
      const projection = args.getProjectionData({
        tileID: { canonical: batch.tile },
        applyTerrainMatrix: false,
      });
      gl.uniformMatrix4fv(matrix, false, projection.mainMatrix);
      gl.uniform1f(detail, amount);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(
        gl.TRIANGLE_STRIP,
        0,
        4,
        batch.instances.length / stride,
      );
      gl.depthMask(true);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    },
    onRemove(_, gl) {
      map.off('moveend', invalidate);
      map.off('sourcedata', sourceChanged);
      map.off('idle', refresh);
      map.off('webglcontextrestored', restore);
      if (image) image.onload = null;
      delete dataset.mapExtrusionSurfaces;
      gl.deleteTexture(texture);
      gl.deleteVertexArray(vao);
      gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
    },
  };
  map.addLayer(layer, layers[index + 1]?.id);
  const added = map.getLayer(layerId);
  return () => {
    if (added && map.getLayer(layerId) === added) map.removeLayer(layerId);
  };
}
