import {
  MercatorCoordinate,
  type LngLatLike,
  type Map as LibreMap,
} from 'maplibre-gl';
import { aerialBuildingsLayerId } from './map-satellite';
import type {
  EdinburghMeshSection,
  EdinburghTransform,
} from './edinburgh-mesh';
import {
  matchingBuildingRanges,
  type BuildingBatch,
} from './edinburgh-mesh-batches';
import type { MeshDrawRange } from './edinburgh-overview-mesh';

export type SightPoint = readonly [east: number, south: number, height: number];
export type SightSurface = EdinburghMeshSection & {
  stride: number;
  transform: EdinburghTransform;
  ranges?: readonly MeshDrawRange[];
};
export type ParkingSightCamera = {
  bearing: number;
  pitch: number;
  zoom: number;
  offset: [number, number];
};

type FindRevealBearing = (
  location: LngLatLike,
  height: number,
  camera: ParkingSightCamera,
) => number | null | undefined;

const providers = new WeakMap<LibreMap, FindRevealBearing>();

export function registerBuildingSightlines(
  map: LibreMap,
  findBearing: FindRevealBearing,
) {
  providers.set(map, findBearing);
  return () => {
    if (providers.get(map) === findBearing) providers.delete(map);
  };
}

export function parkingRevealBearing(
  map: LibreMap,
  location: LngLatLike,
  height: number,
  camera: ParkingSightCamera,
) {
  return (
    providers.get(map)?.(location, height, camera) ??
    nativeBuildingRevealBearing(map, location, height, camera)
  );
}

export function parkingCameraOffset(
  { pitch, bearing, offset }: ParkingSightCamera,
  cameraDistance: number,
): SightPoint {
  const tilt = (pitch * Math.PI) / 180;
  const angle = (bearing * Math.PI) / 180;
  const sin = Math.sin(tilt);
  const cos = Math.cos(tilt);
  // The pixel offset follows a ray from the camera through the screen.
  // Scale that ray to intersect the map plane at the selected neuk.
  const [x, y] = offset;
  const depth = cos / (cos + (y / cameraDistance) * sin);
  const east = -x * depth;
  const south = (cameraDistance * sin - y * cos) * depth;
  return [
    east * Math.cos(angle) - south * Math.sin(angle),
    east * Math.sin(angle) + south * Math.cos(angle),
    cameraDistance * cos,
  ];
}

// Clip a single camera segment against each batch in map coordinates. Only
// batches that the segment actually crosses need a triangle-level test.
const axes = [
  ['minX', 'maxX'],
  ['minY', 'maxY'],
  ['minZ', 'maxZ'],
] as const;
function crossesBatch(box: BuildingBatch, origin: SightPoint, ray: SightPoint) {
  let entry = 0,
    exit = 1;
  for (let i = 0; i < 3; i++) {
    const low = box[axes[i][0]] - origin[i];
    const high = box[axes[i][1]] - origin[i];
    const d = ray[i];
    if (d === 0) {
      if (low > 0 || high < 0) return false;
      continue;
    }
    entry = Math.max(entry, (d > 0 ? low : high) / d);
    exit = Math.min(exit, (d > 0 ? high : low) / d);
    if (entry > exit) return false;
  }
  return true;
}

// Two-sided Möller–Trumbore intersection. Transform the ray into the
// tile once. Even a dense block needs no per-triangle allocations.
function blocksSightline(
  origin: SightPoint,
  ray: SightPoint,
  { vertices: v, indices, stride, transform, batches, ranges }: SightSurface,
) {
  const candidates = matchingBuildingRanges(batches, ranges, (box) =>
    crossesBatch(box, origin, ray),
  );
  if (!candidates.length) return false;
  const [ox, oy, step] = transform;
  const x = (origin[0] - ox) / step,
    y = (origin[1] - oy) / step,
    z = origin[2] * 10;
  const dx = ray[0] / step,
    dy = ray[1] / step,
    dz = ray[2] * 10;
  const tolerance = (1e-8 * 10) / (step * step);

  for (const { first, count } of candidates) {
    for (let i = first; i < first + count; i += 3) {
      const a = indices[i] * stride,
        b = indices[i + 1] * stride,
        c = indices[i + 2] * stride;
      const ex = v[b] - v[a],
        ey = v[b + 1] - v[a + 1],
        ez = v[b + 2] - v[a + 2];
      const fx = v[c] - v[a],
        fy = v[c + 1] - v[a + 1],
        fz = v[c + 2] - v[a + 2];
      const nx = dy * fz - dz * fy,
        ny = dz * fx - dx * fz,
        nz = dx * fy - dy * fx;
      const determinant = ex * nx + ey * ny + ez * nz;
      if (Math.abs(determinant) < tolerance) continue;
      const tx = x - v[a],
        ty = y - v[a + 1],
        tz = z - v[a + 2];
      const u = (tx * nx + ty * ny + tz * nz) / determinant;
      if (u < 0 || u > 1) continue;
      const qx = ty * ez - tz * ey,
        qy = tz * ex - tx * ez,
        qz = tx * ey - ty * ex;
      const w = (dx * qx + dy * qy + dz * qz) / determinant;
      if (w < 0 || u + w > 1) continue;
      const fraction = (fx * qx + fy * qy + fz * qz) / determinant;
      if (fraction > 1e-5 && fraction < 1 - 1e-5) return true;
    }
  }
  return false;
}

const orbitOffsets = [
  20, -20, 40, -40, 65, -65, 90, -90, 120, -120, 150, -150, 180,
];

export function findClearBuildingBearing(
  target: SightPoint,
  eye: SightPoint,
  bearing: number,
  surfaces: readonly SightSurface[],
) {
  const direction: SightPoint = [
    eye[0] - target[0],
    eye[1] - target[1],
    eye[2] - target[2],
  ];
  const blocked = (ray: SightPoint) =>
    surfaces.some((surface) => blocksSightline(target, ray, surface));
  return clearBearing(direction, bearing, blocked);
}

function clearBearing(
  direction: SightPoint,
  bearing: number,
  blocked: (ray: SightPoint) => boolean,
) {
  if (!blocked(direction)) return null;
  for (const offset of orbitOffsets) {
    const angle = (offset * Math.PI) / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    if (
      !blocked([
        direction[0] * cos - direction[1] * sin,
        direction[0] * sin + direction[1] * cos,
        direction[2],
      ])
    )
      return bearing + offset;
  }
  return null;
}

type FootprintPoint = [number, number];
type BuildingPrism = {
  rings: FootprintPoint[][];
  base: number;
  roof: number;
};

export function blocksBuildingPrism(
  ray: SightPoint,
  { rings, base, roof }: BuildingPrism,
) {
  const [east, south, up] = ray;
  // The origin is the neuk. Check for a roof hit and then the walls, including
  // courtyard walls, before the segment reaches the proposed camera.
  const roofHit = roof / up;
  if (roofHit > 0 && roofHit < 1) {
    const x = east * roofHit;
    const y = south * roofHit;
    const inside = (ring: FootprintPoint[]) => {
      let hit = false;
      for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = ring[i - 1];
        const [bx, by] = ring[i];
        if (ay > y !== by > y && x < ax + ((bx - ax) * (y - ay)) / (by - ay))
          hit = !hit;
      }
      return hit;
    };
    if (inside(rings[0]) && !rings.slice(1).some(inside)) return true;
  }
  return rings.some((ring) => {
    for (let i = 1; i < ring.length; i++) {
      const [x, y] = ring[i - 1];
      const dx = ring[i][0] - x;
      const dy = ring[i][1] - y;
      const determinant = east * dy - south * dx;
      if (Math.abs(determinant) < 1e-8) continue;
      const hit = (x * dy - y * dx) / determinant;
      const alongWall = (x * south - y * east) / determinant;
      const height = hit * up;
      if (
        hit > 1e-5 &&
        hit < 1 &&
        alongWall >= 0 &&
        alongWall <= 1 &&
        height >= base &&
        height <= roof
      )
        return true;
    }
    return false;
  });
}

function nativeBuildingRevealBearing(
  map: LibreMap,
  location: LngLatLike,
  height: number,
  camera: ParkingSightCamera,
) {
  if (!map.getLayer(aerialBuildingsLayerId) || map.getZoom() < 15) return null;
  const origin = MercatorCoordinate.fromLngLat(location);
  const units = origin.meterInMercatorCoordinateUnits();
  const ground = (map.queryTerrainElevation(location) ?? 0) + height;
  const distance =
    map.getCanvas().clientHeight /
    (2 * Math.tan((map.getVerticalFieldOfView() * Math.PI) / 360));
  const metresPerPixel = 1 / (512 * 2 ** camera.zoom * units);
  const [x, y, z] = parkingCameraOffset(camera, distance);
  const direction: SightPoint = [
    x * metresPerPixel,
    y * metresPerPixel,
    z * metresPerPixel - height,
  ];
  const radius = Math.hypot(direction[0], direction[1]);
  const geometry = map.queryRenderedFeatures({
    layers: [aerialBuildingsLayerId],
  });
  const buildings: BuildingPrism[] = [];
  for (const { geometry: shape, properties } of geometry) {
    const roof = properties.render_height;
    if (typeof roof !== 'number' || roof <= 0) continue;
    const polygons: number[][][][] =
      shape.type === 'Polygon'
        ? [shape.coordinates]
        : shape.type === 'MultiPolygon'
          ? shape.coordinates
          : [];
    for (const polygon of polygons) {
      const outline = polygon[0];
      if (!outline?.length) continue;
      const rings = polygon.map((ring) =>
        ring.map(([lng, lat]): FootprintPoint => {
          const p = MercatorCoordinate.fromLngLat([lng, lat]);
          return [(p.x - origin.x) / units, (p.y - origin.y) / units];
        }),
      );
      if (
        rings[0].every(([east]) => east < -radius) ||
        rings[0].every(([east]) => east > radius) ||
        rings[0].every(([, south]) => south < -radius) ||
        rings[0].every(([, south]) => south > radius)
      )
        continue;
      const [lng, lat] = outline[0];
      const base = (map.queryTerrainElevation([lng, lat]) ?? 0) - ground;
      buildings.push({
        rings,
        base: base + (Number(properties.render_min_height) || 0),
        roof: base + roof,
      });
    }
  }
  return clearBearing(direction, camera.bearing, (ray) =>
    buildings.some((building) => blocksBuildingPrism(ray, building)),
  );
}
