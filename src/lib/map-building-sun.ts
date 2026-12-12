import type { MercatorCoordinate, CustomRenderMethodInput } from 'maplibre-gl';
import { roofTileExtent, wallOriginTile } from './map-aerial-roof-geometry';

// The fixed daylight direction matches the fixtures and the roof materials.
// Coordinates increase east, south and up. A vertical metre moves the
// projected shadow west and north on the horizontal plane.
const east = 0.55 / 0.7;
const south = 0.46 / 0.7;
const resolution = 1024;
export const buildingSunMinZoom = 16.25;

/** Light-space box in local tile coordinates. Snap to whole blocks so turning
 * the camera and small translations reuse exactly the same depth samples. */
export function buildingSunFrame(
  center: MercatorCoordinate,
  ground: number,
  zoom: number,
) {
  const span = zoom < 17.8 ? 480 : zoom < 19.2 ? 240 : 120;
  const block = span / 4;
  const tiles = 2 ** wallOriginTile.z;
  const metres = 1 / (tiles * center.meterInMercatorCoordinateUnits());
  const x = Math.round(
    ((center.x * tiles - wallOriginTile.x) * metres - ground * east) / block,
  );
  const y = Math.round(
    ((center.y * tiles - wallOriginTile.y) * metres - ground * south) / block,
  );
  const scale = 2 / span;
  const xy = (metres * scale) / roofTileExtent;
  const left = (x * block + ground * east - span / 2) / metres;
  const top = (y * block + ground * south - span / 2) / metres;
  const width = span / metres;
  const bounds: [number, number, number, number] = [
    (wallOriginTile.x + left) / tiles,
    (wallOriginTile.y + top) / tiles,
    (wallOriginTile.x + left + width) / tiles,
    (wallOriginTile.y + top + width) / tiles,
  ];
  return {
    bounds,
    area: [
      left * roofTileExtent,
      top * roofTileExtent,
      width * roofTileExtent,
    ] as const,
    key: `${x}/${y}/${span}`,
    // Elevations -45 to 315 m, well beyond the local range. Larger heights
    // are nearer the light, so the usual LESS depth test keeps the topmost.
    matrix: new Float32Array([
      xy,
      0,
      0,
      0,
      0,
      xy,
      0,
      0,
      -east * scale,
      -south * scale,
      -1 / 180,
      0,
      -x * block * scale,
      -y * block * scale,
      135 / 180,
      1,
    ]),
  };
}

export const buildingSunVertex = `#version 300 es
layout(location = 0) in vec3 a_position;
uniform mat4 u_sun_matrix;
uniform vec3 u_packed_tile;
void main() {
  vec2 xy = u_packed_tile.xy + a_position.xy * u_packed_tile.z;
  gl_Position = u_sun_matrix * vec4(xy, a_position.z * 0.1, 1.0);
}`;
export const buildingSunFragment = `#version 300 es
precision mediump float;
void main() {}`;

export const buildingSunLighting = `
uniform highp sampler2D u_sun_depth;
uniform float u_sun_amount;
in highp vec3 v_sun;

float buildingShade() {
  if (u_sun_amount <= 0.0) return 0.0;
  highp vec2 edge = min(v_sun.xy, 1.0 - v_sun.xy);
  float margin = min(edge.x,edge.y);
  if (margin < 0.002) return 0.0;
  highp vec2 pixel = v_sun.xy * ${resolution}.0 - 0.5;
  ivec2 at = ivec2(floor(pixel));
  highp vec4 depth = vec4(
    texelFetch(u_sun_depth,at,0).r,
    texelFetchOffset(u_sun_depth,at,0,ivec2(1,0)).r,
    texelFetchOffset(u_sun_depth,at,0,ivec2(0,1)).r,
    texelFetchOffset(u_sun_depth,at,0,ivec2(1,1)).r
  );
  // Fade very shallow differences instead of shadowing the roof itself.
  vec4 shade = smoothstep(vec4(0.0007),vec4(0.0028),v_sun.z-depth);
  vec2 t = fract(pixel);
  vec2 row = mix(shade.xz,shade.yw,t.x);
  return mix(row.x,row.y,t.y)*smoothstep(0.01,0.14,margin)*u_sun_amount;
}`;

// Sample MapLibre's terrain in the same pass as the cached depth map. A
// coarse, draped mesh receives light without altering the map's depth buffer.
const grid = 48;
export const groundVertex = `#version 300 es
uniform mat4 u_matrix;
uniform mat4 u_sun_matrix;
uniform highp sampler2D u_ground;
uniform vec3 u_area;
out highp vec3 v_sun;
out highp float v_valid;
void main() {
  const ivec2 corners[6] = ivec2[6](ivec2(0),ivec2(1,0),ivec2(1),
    ivec2(0),ivec2(1),ivec2(0,1));
  int cell = gl_VertexID/6;
  ivec2 ij = ivec2(cell % ${grid},cell / ${grid}) + corners[gl_VertexID%6];
  vec4 samplePoint = texelFetch(u_ground,ivec2(ij.x,${grid}-ij.y),0);
  vec2 xy = u_area.xy + u_area.z * (vec2(ij)+0.5)/${grid + 1}.0;
  vec4 position = vec4(xy,samplePoint.r,1.0);
  v_valid = samplePoint.a;
  v_sun = (u_sun_matrix*position).xyz*0.5 + 0.5;
  gl_Position = u_matrix*position;
}`;
export const groundFragment = `#version 300 es
precision mediump float;
in highp float v_valid;
out vec4 color;
${buildingSunLighting}
void main() {
  // Imagery often already contains shade. Keep shadow density low and allow
  // all the surface detail, including road markings, to show through.
  float shade = 0.26 * step(0.999,v_valid) * buildingShade();
  color = vec4(vec3(0.06,0.09,0.16)*shade,shade);
}`;

type SunFrame = ReturnType<typeof buildingSunFrame>;
export function createSunGround(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
) {
  const texture = gl.createTexture();
  const vao = gl.createVertexArray();
  const dispose = () => {
    gl.deleteTexture(texture);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
  };
  if (!texture || !vao) {
    dispose();
    return null;
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, grid + 1, grid + 1);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.bindTexture(gl.TEXTURE_2D, null);
  const location = (name: string) => gl.getUniformLocation(program, name);
  const matrix = location('u_matrix'),
    area = location('u_area');
  const sunMatrix = location('u_sun_matrix'),
    sunAmount = location('u_sun_amount');
  const sunDepth = location('u_sun_depth'),
    ground = location('u_ground');
  return {
    dispose,
    update(
      frame: SunFrame,
      sample: NonNullable<CustomRenderMethodInput['renderTerrainHeightMap']>,
    ) {
      sample({
        texture,
        width: grid + 1,
        height: grid + 1,
        bounds: frame.bounds,
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    },
    draw(
      frame: SunFrame,
      transform: Float32List,
      depth: WebGLTexture,
      amount: number,
    ) {
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, depth);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(ground, 0);
      gl.uniform1i(sunDepth, 3);
      gl.uniform1f(sunAmount, amount);
      gl.uniformMatrix4fv(matrix, false, transform);
      gl.uniformMatrix4fv(sunMatrix, false, frame.matrix);
      gl.uniform3f(area, ...frame.area);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, grid * grid * 6);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.bindVertexArray(null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    },
  };
}

/** A single 2 MiB depth target. No colour attachment, readback or per-frame
 * shadow pass. A failed allocation leaves the regular daylight shader usable. */
export function createBuildingSun(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
) {
  const depth = gl.createTexture();
  const framebuffer = gl.createFramebuffer();
  const vao = gl.createVertexArray();
  const dispose = () => {
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(depth);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
  };
  if (!depth || !framebuffer || !vao) {
    dispose();
    return null;
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, depth);
  gl.texStorage2D(
    gl.TEXTURE_2D,
    1,
    gl.DEPTH_COMPONENT16,
    resolution,
    resolution,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.DEPTH_ATTACHMENT,
    gl.TEXTURE_2D,
    depth,
    0,
  );
  gl.drawBuffers([gl.NONE]);
  gl.readBuffer(gl.NONE);
  const complete =
    gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!complete) {
    dispose();
    return null;
  }
  const matrix = gl.getUniformLocation(program, 'u_sun_matrix');
  const tile = gl.getUniformLocation(program, 'u_packed_tile');
  return {
    depth,
    dispose,
    render(
      projection: Float32Array,
      draw: (tile: WebGLUniformLocation | null) => void,
    ) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(0, 0, resolution, resolution);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.depthRange(0, 1);
      gl.depthFunc(gl.LESS);
      gl.clearDepth(1);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.4, 3);
      gl.useProgram(program);
      gl.uniformMatrix4fv(matrix, false, projection);
      gl.bindVertexArray(vao);
      gl.enableVertexAttribArray(0);
      draw(tile);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    },
  };
}
