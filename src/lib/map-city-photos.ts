import { roofTileExtent, wallOriginTile } from './map-aerial-roof-geometry';
import {
  gatePhotoPlanes,
  wallVertexStride as stride,
} from './map-aerial-walls';
import { princesStreetPhotoPlane } from './princes-street-facades';
import { groupBuildingTriangles } from './edinburgh-mesh-batches';
import { prepareCityWalls } from './edinburgh-wall-runs';
import type { EdinburghMesh, EdinburghTransform } from './edinburgh-mesh';
import { princesStreetCornice } from './princes-street-architecture';
import { princesStreetRoofPlane } from './princes-street-roof-photo';

const tiles = 2 ** wallOriginTile.z;
const planes = [princesStreetPhotoPlane, ...gatePhotoPlanes].map(
  (plane, side) => {
    const x = (plane.start.x * tiles - wallOriginTile.x) * roofTileExtent;
    const y = (plane.start.y * tiles - wallOriginTile.y) * roofTileExtent;
    const dx = plane.dx * tiles * roofTileExtent,
      dy = plane.dy * tiles * roofTileExtent;
    return {
      x,
      y,
      dx,
      dy,
      length: Math.hypot(dx, dy),
      tolerance: plane.tolerance * tiles * roofTileExtent,
      bottom: plane.bottom,
      top: plane.top,
      side,
    };
  },
);

// The city raster averages some roof edges with the road. Use the existing
// traced cornice at the street line and the calibrated flat deck behind it.
// Apply the same correction to both sides of each roof/wall seam.
function fitCityFrontage(
  v: Int16Array,
  vertexStride: number,
  [ox, oy, step]: EdinburghTransform,
) {
  const plane = planes[0];
  const wall = vertexStride === stride;
  const metresPerUnit =
    1 /
    (princesStreetPhotoPlane.start.meterInMercatorCoordinateUnits() *
      tiles *
      roofTileExtent);
  for (let i = 0; i < v.length; i += vertexStride) {
    if ((wall && v[i + 7] !== 0) || v[i + 2] < 720) continue;
    const x = ox + v[i] * step,
      y = oy + v[i + 1] * step;
    const u =
      ((x - plane.x) * plane.dx + (y - plane.y) * plane.dy) / plane.length ** 2;
    if (u < -0.002 || u > 1.002) continue;
    const d =
      (((x - plane.x) * plane.dy - (y - plane.y) * plane.dx) * metresPerUnit) /
      plane.length;
    if (d < -0.45 || d > 31) continue;
    const measured = v[i + 2] / 10;
    let height = measured;
    if (d < 5.4) {
      const cornice = princesStreetCornice(u);
      height = d <= 0.42 ? cornice : Math.max(measured, cornice - 0.09 * d);
    } else if (u > 0.52 && measured > 78) {
      height = princesStreetRoofPlane(
        {
          x: (x / roofTileExtent + wallOriginTile.x) / tiles,
          y: (y / roofTileExtent + wallOriginTile.y) / tiles,
        },
        measured,
      );
    }
    if (wall) v[i + 4] += Math.round((height - measured) * 16);
    v[i + 2] = Math.round(height * 10);
  }
}

// Match whole wall runs before splitting the index buffer into spatial cells.
// Matching one fragment at a time also catches the sides of unrelated bays.
function photoWall(x: number, y: number, dx: number, dy: number) {
  const length = Math.hypot(dx, dy);
  if (length < (0.5 * roofTileExtent) / 85.5) return;
  for (const plane of planes) {
    const a = x - plane.x,
      b = y - plane.y;
    if (Math.abs(dx * plane.dx + dy * plane.dy) < 0.9 * length * plane.length)
      continue;
    const distance0 = Math.abs(a * plane.dy - b * plane.dx);
    const distance1 = Math.abs((a + dx) * plane.dy - (b + dy) * plane.dx);
    if (Math.max(distance0, distance1) > plane.tolerance * plane.length)
      continue;
    const start = (a * plane.dx + b * plane.dy) / plane.length ** 2;
    const end = start + (dx * plane.dx + dy * plane.dy) / plane.length ** 2;
    if (Math.min(start, end) < -0.025 || Math.max(start, end) > 1.025) continue;
    return plane;
  }
}

export function nearCityPhotos([ox, oy, step]: EdinburghTransform) {
  const half = 4096 * step;
  return planes.some(
    (p) =>
      Math.abs(ox - p.x - p.dx / 2) <=
        half + Math.abs(p.dx) / 2 + p.tolerance &&
      Math.abs(oy - p.y - p.dy / 2) <= half + Math.abs(p.dy) / 2 + p.tolerance,
  );
}

// Only tiles that intersect the registered photography need
// the map's traced profiles. Everywhere else grouping runs in the worker.
export function calibrateCityPhotos(mesh: EdinburghMesh, roofStride: number) {
  const { roofs, walls, transform } = mesh;
  fitCityFrontage(roofs.vertices, roofStride, transform);
  fitCityFrontage(walls.vertices, stride, transform);
  walls.indices = prepareCityWalls(walls.vertices, walls.indices, stride, {
    transform,
    photoWall,
  });
  roofs.batches = groupBuildingTriangles(
    roofs.vertices,
    roofs.indices,
    roofStride,
    transform,
  );
  walls.batches = groupBuildingTriangles(
    walls.vertices,
    walls.indices,
    stride,
    transform,
  );
}
