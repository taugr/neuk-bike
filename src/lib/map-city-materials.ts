export const windowBaysShader = `
// Only used for plain, full-height spans without modelled openings. Work in
// metres and centre an integer number of bays so no window wraps a corner.
vec4 cityBays(vec3 stone, highp vec2 metres, float width, bool modern, float light, float eave,float storey) {
  highp float bayWidth = width/max(2.0,floor(width/(modern?3.25:2.76)+0.5));
  highp vec2 cells = metres / vec2(bayWidth,storey);
  vec2 pixel = fwidth(cells);
  float visible = 1.0 - smoothstep(0.18,0.72,max(pixel.x,pixel.y));
  vec2 pos = fract(cells);
  float crown = eave - (0.82-pos.y)*storey;
  visible *= smoothstep(0.0,0.32,metres.y)*smoothstep(0.0,0.36,crown);
  vec2 size = vec2(modern?0.286:0.19,modern?0.241:0.28);
  vec2 d = abs(pos-vec2(0.5,0.535))-size;
  float aa = clamp(0.48*max(pixel.x,pixel.y),0.004,0.16);
  float frame = 1.0-smoothstep(0.045-aa,0.045+aa,max(d.x,d.y));
  float aperture = 1.0-smoothstep(-aa,aa,max(d.x,d.y));
  float reveal = 1.0-smoothstep(-0.023-aa,-0.023+aa,max(d.x,d.y));
  float sash = 1.0-smoothstep(0.002,0.014+aa,min(abs(pos.x-0.5),abs(pos.y-0.54)));
  float sill = (1.0-smoothstep(-aa,aa,abs(pos.y-0.51+size.y)-0.022))*
               (1.0-smoothstep(0.04,0.06+aa,d.x));
  // A shaded return across the top, varied interior light and occasional
  // blinds soften the repeated bays. All are locked to the façade in metres.
  highp vec2 cell = floor(cells);
  highp vec2 noise = fract(cell*vec2(0.2731,0.2137)+vec2(light*5.4,width*0.071));
  float seed = fract(dot(noise,noise.yx+vec2(3.561,4.223)));
  float sky = clamp(pos.y*0.88+seed*0.54-0.16,0.0,1.0);
  vec3 reflected = mix(vec3(0.076,0.11,0.14),vec3(0.37,0.46,0.52),sky);
  float blind = smoothstep(0.76,0.84,seed)*smoothstep(0.5-aa,0.5+aa,pos.y+noise.x*0.31-0.15);
  reflected = mix(reflected,vec3(0.63,0.57,0.48),blind*0.68);
  float inset = max(pos.y-0.535-size.y,0.5-pos.x-size.x);
  reflected *= light*(1.0-0.38*smoothstep(-0.115-aa,-0.034+aa,inset));
  vec3 glass = mix(reflected,stone*1.12,sash*0.61*visible);
  vec3 finish = mix(stone*(1.0+0.12*frame),stone*0.34,aperture);
  vec3 colour = mix(stone,mix(finish,glass,reveal)+stone*sill*0.25,visible);
  return vec4(colour,max(frame,sill)*visible);
}`;

export const cityMaterialPath = '/textures/edinburgh-materials-v1.webp';

// Keep the same palette and light direction when switching from the
// vertex-lit overview to close surfaces.
export const cityDaylight = `
const vec3 citySun = vec3(0.55,0.46,0.70);
vec3 roofFinish(float pitched, float variation) {
  float t = 0.5+0.5*variation;
  vec3 slate = mix(vec3(0.26,0.29,0.32),vec3(0.40,0.41,0.42),t);
  vec3 deck = mix(vec3(0.405,0.39,0.37),vec3(0.565,0.55,0.51),t);
  return mix(deck,slate,pitched);
}
vec3 roofLight(vec3 finish, vec3 normal) {
  float diffuse = max(0.0,dot(citySun,normal));
  float sky = 0.5 + 0.5*normal.z;
  vec3 ambient = vec3(0.34,0.43,0.55)*sky + vec3(0.08,0.06,0.04);
  vec3 irradiance = ambient + vec3(1.0,0.86,0.69)*diffuse;
  return finish*sqrt(irradiance);
}

vec3 wallLight(float light) {
  float sunlit = smoothstep(0.80,1.14,light);
  return light * mix(vec3(0.85,0.92,1.0),vec3(1.01,0.99,0.948),sunlit);
}
`;

// The repeat texture keeps the fine relief stable across zoom and camera
// motion. R = stone courses, G = slate, B = weathering at multiple scales.
export const cityMaterialShader = `
${cityDaylight}
uniform sampler2D u_city_material;
uniform float u_city_relief;
vec3 cityRoof(highp vec2 metres,vec3 normal,float pitched,float variation) {
  // The overview retains the surveyed normals and diffuse lighting. Facets
  // and highlights only become resolvable at the detailed tile zooms.
  if (u_city_relief>0.0) {
    highp vec3 point = vec3(v_roof_metres,v_elevation);
    vec3 geometric = normalize(cross(dFdy(point),dFdx(point)));
    if (geometric.z>0.15) normal = normalize(mix(normal,geometric,0.37*u_city_relief));
  }
  float patina = 0.0;
  float relief = 0.0;
  if (u_city_relief>0.0) {
    vec3 tile = texture(u_city_material,metres/vec2(6.45,5.62)).rgb-0.5;
    patina = (texture(u_city_material,v_roof_metres/24.6).b-0.5)*u_city_relief;
    relief = mix(tile.b*0.21, tile.g*0.91, pitched)*u_city_relief;
  }
  // Small changes in rooftop slope affect light but not the underlying
  // material. Larger stains vary continuously across tile boundaries.
  vec3 finish = roofFinish(pitched,variation);
  finish *= 1.0 + relief + 0.145*patina;
  finish += vec3(0.064,0.032,-0.023)*patina;
  vec3 colour = roofLight(finish,normal);
  if (u_city_relief<=0.0) return colour;
  float glint = pow(clamp(dot(normal,normalize(citySun+u_view_direction)),0.0,1.0),24.0);
  float grazing = 1.0-clamp(dot(normal,u_view_direction),0.0,1.0);
  float fresnel = grazing*grazing;
  vec3 reflection = vec3(0.062*glint*(1.0+relief)) + vec3(0.08,0.11,0.14)*fresnel*fresnel;
  return colour+u_city_relief*reflection;
}

vec3 cityStone(vec3 base,highp vec2 metres,float eave,float light) {
  float wet = 1.0-smoothstep(0.0,3.7,metres.y);
  float ledge = 1.0-smoothstep(0.04,0.28,eave);
  float sheltered = 1.0-smoothstep(0.2,1.1,eave);
  if (u_city_relief>0.0) {
    vec3 relief = texture(u_city_material,metres/vec2(6.9,5.65)).rgb-0.5;
    float vertical = texture(u_city_material,metres/vec2(4.4,16.0)).b-0.5;
    float stone = relief.r*0.65 + relief.b*0.055;
    float streaks = (0.08+0.29*wet+0.28*sheltered)*vertical;
    base *= 1.0 + (stone+streaks)*u_city_relief;
  }
  float soot = 1.0 - 0.32*wet - 0.31*sheltered;
  vec3 masonry = base*wallLight(light);
  return masonry * (soot+0.18*ledge);
}

${windowBaysShader}`;
