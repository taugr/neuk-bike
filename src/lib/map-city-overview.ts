import { roofTileExtent, trainShedAxis } from './map-aerial-roof-geometry';
import { cityDaylight } from './map-city-materials';

// The axis alone includes the tower and some steep neighbouring roofs.
// Waverley's gently pitched platform glazing is at 60–65 m above sea level.
export const isStationGlazing = `
bool stationGlazing() {
  const vec2 axis = vec2(${Math.round(trainShedAxis.x * 4096)}.0,${Math.round(trainShedAxis.y * 4096)}.0);
  return all(equal(a_roof_surface.zw,axis)) && a_wall.y < 204.8 && a_position.z <= 650.0;
}`;

export const overviewFadeShader = `
uniform float u_model_opacity;
uniform float u_overview_opacity;
uniform highp vec3 u_overview_tile;
uniform vec4 u_overview_edges;
float modelOpacity(highp vec2 uv) {
  if (u_overview_tile.z <= 0.0) return u_model_opacity;
  highp vec2 tile = (uv - u_overview_tile.xy) * u_overview_tile.z;
  vec4 distances = clamp(vec4(tile, 1.0 - tile), 0.0, 1.0);
  vec4 fade = mix(vec4(1.0), smoothstep(vec4(0.0),vec4(0.16),distances),u_overview_edges);
  return u_model_opacity * u_overview_opacity * min(min(fade.x,fade.y),min(fade.z,fade.w));
}`;

// At city scale a wall is often only a few pixels high. Light its vertices,
// retaining the surveyed roof normals, without running the close-up material
// shader on every fragment. No samplers or additional geometry are needed.
export const overviewVertex = `#version 300 es
layout(location=0) in vec3 a_position;
layout(location=1) in vec4 a_wall;
layout(location=2) in float a_below_eave;
layout(location=3) in vec4 a_roof_surface;
uniform mat4 u_matrix;
uniform vec3 u_packed_tile;
uniform bool u_wall;
out mediump vec3 v_colour;
out highp vec2 v_uv;
out highp vec3 v_detail;
${cityDaylight}
${isStationGlazing}
void main() {
  vec2 xy = u_packed_tile.xy + a_position.xy*u_packed_tile.z;
  gl_Position = u_matrix*vec4(xy,a_position.z*0.1,1.0);
  v_uv = xy/${roofTileExtent}.0;
  v_detail = vec3(0.0);
  if (u_wall) {
    float masonry = a_roof_surface.x;
    vec3 stone = mix(vec3(0.70,0.60,0.49),vec3(0.65,0.62,0.56),step(2.5,masonry));
    if (masonry==4.0) stone = vec3(0.78,0.67,0.54);
    float contact = mix(0.77,1.0,smoothstep(-2.0,3.7,a_wall.y/16.0));
    v_colour = stone * wallLight(a_wall.z/1024.0) * contact;
    if (a_wall.w!=1.0 && a_roof_surface.y>=-2.0)
      v_detail = vec3(a_wall.xy/vec2(44.16,49.28),a_below_eave/16.0);
  } else {
    vec2 slope = a_roof_surface.xy/4096.0;
    vec3 normal = normalize(vec3(slope,sqrt(max(0.001,1.0-dot(slope,slope)))));
    vec3 finish = roofFinish(smoothstep(0.18,0.55,a_wall.y/1024.0),a_wall.x/1024.0);
    if (stationGlazing()) {
      finish = vec3(0.365,0.45,0.53);
      v_detail = vec3(dot(v_uv*85.5,a_roof_surface.zw/4096.0)/7.0,0.0,1.0);
    }
    v_colour = roofLight(finish,normal);
  }
}`;

export const overviewFragment = `#version 300 es
precision mediump float;
in vec3 v_colour;
in highp vec2 v_uv;
in highp vec3 v_detail;
uniform bool u_wall;
out vec4 outColor;
${overviewFadeShader}
void main() {
  vec3 colour = v_colour;
  // Filter the impression of window bays and roof ribs as they fall
  // below a pixel. The detailed mesh supplies the actual recessed openings.
  if (u_wall) {
    vec2 pixels = fwidth(v_detail.xy);
    float visibility = 1.0-smoothstep(0.14,0.82,max(pixels.x,pixels.y));
    vec2 size = abs(fract(v_detail.xy)-vec2(0.5,0.53));
    vec2 edge = vec2(0.19,0.27);
    vec2 aa = clamp(pixels*0.52,vec2(0.006),vec2(0.25));
    vec2 opening = 1.0-smoothstep(edge-aa,edge+aa,size);
    colour *= 1.0-vec3(0.58,0.49,0.38)*opening.x*opening.y*visibility*smoothstep(0.0,0.85,v_detail.z);
  } else if (v_detail.z>0.5) {
    float pixels = fwidth(v_detail.x);
    float rib = 1.0-smoothstep(0.025,0.04+pixels*0.61,abs(fract(v_detail.x+0.5)-0.5));
    colour += vec3(0.17)*rib*(1.0-smoothstep(0.23,0.82,pixels));
  }
  outColor = vec4(colour,1.0)*modelOpacity(v_uv);
}`;
