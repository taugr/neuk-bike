import type { ModelKind } from './parking-model-catalog';

// West, south, width and depth in metres. Fit a cell to the projected shape
// with a clear border for mipmaps. A bare hoop needs a fraction of the area
// of a shelter, so its thin rails get more texels and less overdraw.
export function parkingShadowPlane(
  kind: ModelKind,
  covered: boolean,
  standCount = 3,
): [number, number, number, number] {
  if (kind === 'two-tier' && covered) return [-4.5, -2.0, 6.8, 6.15];
  if (covered || kind === 'shelter' || kind === 'shed')
    return [-4, -1.9, 6.2, 5.6];
  if (kind === 'stands') {
    const half = (standCount - 1) * 0.6;
    return [-1.2, -0.33 - half, 1.96, 1.14 + 2 * half];
  }
  if (
    kind === 'tree' ||
    kind === 'two-tier' ||
    kind === 'lockers' ||
    kind === 'vertical'
  )
    return [-3.24, -1.6, 5.15, 4.45];
  return [-2.88, -1.14, 4.87, 3.13];
}

export const parkingSun = [0.55, -0.46, 0.7] as const;

export const parkingVertexShader = `#version 300 es
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_expand;
uniform bool u_surface_ready;
uniform vec4 u_shadow_plane;
layout(location=0) in vec3 a_position;
layout(location=1) in vec3 a_normal;
layout(location=2) in vec4 a_color;
layout(location=3) in float a_finish;
out vec3 v_position;
out vec3 v_normal;
out vec4 v_color;
flat out highp int v_finish;
void main(){
  v_finish = int(a_finish);
  v_position = a_position;
  v_normal = a_normal;
  v_color = a_color;
  if (v_finish == 6 && u_surface_ready) {
    // Replace the individual contact patches with one projected silhouette.
    vec2 uv = 0.5 + 0.5 * a_normal.xy;
    v_position.xy = u_shadow_plane.xy + uv * u_shadow_plane.zw;
    v_normal.xy = uv;
  }
  vec4 position = u_matrix * vec4(v_position, 1.0);
  if (u_expand > 0.0 && position.w > 0.0) {
    vec4 normalPoint = u_matrix * vec4(a_position + a_normal, 1.0);
    vec2 direction = (normalPoint.xy / normalPoint.w - position.xy / position.w) * u_viewport;
    float lengthPx = length(direction);
    if (lengthPx > 0.0001)
      position.xy += direction / lengthPx * (2.0 * u_expand / u_viewport) * position.w;
  }
  gl_Position = position;
}`;

export const parkingFragmentShader = `#version 300 es
precision highp float;
in vec3 v_position;
in vec3 v_normal;
in vec4 v_color;
flat in highp int v_finish;
uniform vec3 u_view;
uniform bool u_satellite;
uniform bool u_outline;
uniform float u_opacity;
uniform sampler2D u_surface;
uniform bool u_surface_ready;
uniform float u_shadow_cell;
out vec4 color;

// An analytic outdoor reflection keeps the sky, horizon and pavement fixed
// in the world as the view rotates. No cube map or environment pass.
vec3 environment(vec3 ray, float blur) {
  float sky = smoothstep(-blur, blur, ray.z);
  vec3 ground = mix(vec3(0.47,0.44,0.395), vec3(0.17,0.185,0.195),
                    smoothstep(-0.65,-0.08,ray.z));
  vec3 dome = mix(vec3(1.03,1.06,1.07), vec3(0.43,0.56,0.70),
                  smoothstep(0.08,0.94,ray.z));
  return mix(ground, dome, sky);
}

float grain(vec2 uv, float column, float lod) {
  if (!u_surface_ready) return 0.0;
  // Keep the filter footprint in its own swatch at all sampled mip levels.
  float pad = exp2(lod) / 128.0;
  vec2 st = vec2(column,7.0) + clamp(fract(uv),vec2(pad),vec2(1.0-pad));
  return textureLod(u_surface,st / 8.0,lod).r - 0.5;
}

void main(){
  if (v_finish == 6) {
    float coverage = 0.30 * (1.0 - smoothstep(0.08,1.0,length(v_normal.xy)));
    if (u_surface_ready) {
      // At oblique angles deep mip levels could bleed between atlas cells.
      float lod = clamp(log2(max(1.0, length(fwidth(v_normal.xy))*94.0)),0.0,2.0);
      vec2 cell = vec2(mod(u_shadow_cell,8.0),floor(u_shadow_cell/8.0));
      vec2 uv = clamp(v_normal.xy,vec2(0.024),vec2(0.976));
      coverage = textureLod(u_surface,(cell+uv)/8.0,lod).r;
    }
    float alpha = u_opacity * coverage;
    color = vec4(vec3(0.043,0.065,0.095) * alpha, alpha);
    return;
  }
  if (u_outline) { color = vec4(0.03,0.05,0.05,1.0); return; }

  vec3 n = normalize(v_normal);
  vec3 light = normalize(vec3(${parkingSun.join(',')}));
  float sun = max(dot(n,light),0.0);
  float sky = 0.5 + 0.5*n.z;
  vec3 reflection = reflect(-u_view,n);
  float highlight = clamp(dot(n,normalize(light+u_view)),0.0,1.0);
  float grazing = 1.0 - min(1.0,abs(dot(n,u_view)));
  float fresnel = grazing*grazing*grazing*grazing;
  float footprint = length(fwidth(v_position));
  float detail = 1.0 - smoothstep(0.022,0.089,footprint);
  float lod = clamp(log2(max(1.0,footprint*122.0)),0.0,3.0);
  vec2 uv = abs(n.z)>0.6 ? v_position.xy : vec2(v_position.x+v_position.y,v_position.z);
  float alpha = v_color.a;
  vec3 base = v_color.rgb;
  vec3 lit;
  if (alpha < 0.99) {
    // Curved polycarbonate is most reflective at glancing angles.
    float glint = pow(highlight,64.0);
    float ribs = smoothstep(0.77,1.0,cos(v_position.y*78.54))*detail;
    vec3 skyColor = environment(reflection,0.10);
    lit = mix(base*vec3(0.65,0.78,0.82),skyColor,0.6 + 0.3*fresnel);
    lit += vec3(glint*0.62 + ribs*0.065);
    alpha = min(0.72, alpha*(0.75+0.22*sky)+0.48*fresnel+0.26*glint+0.048*ribs);
  } else {
    // Cool diffuse skylight, neutral ground bounce and a warmer key light.
    vec3 irradiance = mix(vec3(0.21,0.18,0.16),vec3(0.42,0.50,0.61),sky)
                    + vec3(0.82,0.73,0.59)*sun;
    if (v_finish == 1 || v_finish == 8) {
      float wear = detail*grain(uv*2.0,5.0,lod);
      vec3 reflected = environment(reflection,0.095 + (1.0-detail)*0.18);
      float spec = pow(highlight,54.0);
      vec3 steel = base*vec3(1.10,1.0,0.97);
      lit = steel*(reflected*0.89 + sqrt(irradiance)*0.26);
      lit += vec3(0.57*spec + 0.10*fresnel + 0.18*wear);
      if (v_finish == 8) {
        // 150 mm contrasting bands on the uprights, with a stainless lip.
        float band = abs(v_position.z-0.495);
        float edge = clamp(footprint*0.4,0.001,0.045);
        float mask = 1.0-smoothstep(0.075-edge,0.075+edge,band);
        float lip = 1.0-smoothstep(0.002,0.005+edge,abs(band-0.068));
        lit = mix(lit,vec3(0.145,0.17,0.19)*sqrt(irradiance)+0.14*spec,
                  mask*(1.0-lip*detail)*smoothstep(0.0,0.8,detail));
      }
    } else {
      float relief = 0.0;
      if (detail > 0.0) {
        if (v_finish == 3) {
          float across = abs(n.z)>abs(n.y) ? v_position.y : v_position.z;
          vec2 timber = vec2(v_position.x*0.57,across*1.34);
          if (abs(n.x)>0.82) {
            float radius = length(v_position.yz-vec2(0.0,0.24));
            timber = vec2(v_position.y,radius*2.5);
          }
          relief = 0.74*grain(timber,4.0,lod) + 0.047*sin(timber.y*109.0+sin(timber.x*13.0));
        } else if(v_finish==4) {
          float around = abs(n.y)>abs(n.x) ? v_position.x : v_position.y;
          relief = 0.94*grain(vec2(around*2.3,v_position.z*0.86),2.0,lod);
        } else if(v_finish==9) {
          // The crown is opaque even on older phones. Mipmapped foliage
          // supplies fine leaf detail without hundreds of alpha cutouts.
          relief = 1.32*grain(uv*1.41,3.0,lod);
        } else if (v_finish >= 2) {
          relief = v_finish == 2 ? 0.18*grain(uv*1.25,7.0,lod)
             : (v_finish == 7 ? 0.72 : 0.52)*grain(uv*1.25,6.0,lod);
        }
      }
      lit = base * sqrt(irradiance) * (1.0 + relief*detail);
      if (v_finish == 2) {
        // Gentle sky bounce on vertical enamel, with a broader highlight
        // than the bare zinc on fasteners and tracks.
        float vertical = 1.0-abs(n.z);
        float bounce = smoothstep(0.15,1.68,v_position.z);
        lit *= 1.0 + vertical*(bounce*0.21-0.12);
        lit += environment(reflection,0.36) * (0.055 + 0.29*fresnel);
        lit += vec3(0.32*pow(highlight,34.0));
      }
      if (v_finish == 9) {
        lit *= mix(0.51,1.15,smoothstep(1.50,2.60,v_position.z));
      }
      if (v_finish == 7 || v_finish == 9)
        lit += base*vec3(0.21,0.31,0.06)*max(dot(-n,light),0.0);
    }
    if (u_satellite) lit = max(lit,base*(0.70-0.22*detail));
    lit *= mix(0.66,1.0,smoothstep(0.0,0.29,v_position.z));
  }
  color = vec4(min(lit,vec3(1.0))*alpha,alpha)*u_opacity;
}`;
