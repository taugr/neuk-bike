import { isCyclingPoiPoint, type ParkingPoint } from '@/lib/types';

export const parkingModelsZoom = 17;
export const parkingModelScale = 3.4;

export function getParkingModelMinZoom(trueScale: boolean) {
  return trueScale ? 13 : parkingModelsZoom;
}

export function getParkingModelScale(
  trueScale: boolean,
  zoom = parkingModelsZoom,
) {
  if (trueScale) return 1;
  // Fade the map-symbol enlargement out over the final three zooms. Zoom
  // itself is logarithmic, so the model keeps growing smoothly on screen.
  const amount = Math.min(1, Math.max(0, (22 - zoom) / 3));
  return parkingModelScale ** amount;
}

export { createParkingMesh } from './parking-model-mesh';
export type { ParkingMesh, Vec3 } from './parking-model-mesh';
export type { ModelKind } from './parking-model-catalog';
import {
  resolveParkingModelType,
  parkingModelHasCover,
  type ModelKind,
} from './parking-model-catalog';
export function parkingModelKind(point: ParkingPoint): ModelKind | null {
  return isCyclingPoiPoint(point)
    ? null
    : resolveParkingModelType(point.properties.bicycle_pa);
}

export type ParkingModel = {
  point: ParkingPoint;
  members: ParkingPoint[];
  longitude: number;
  latitude: number;
  kind: ModelKind;
  standCount: 1 | 2 | 3;
  covered: boolean;
  selected: boolean;
};

// Two standard cycles can share one stand. The point data contains no site
// plan, so larger sites and unknown capacities keep a representative row.
function standCount(point: ParkingPoint, kind: ModelKind) {
  const capacity = point.properties.capacity;
  if (
    kind !== 'stands' ||
    (typeof capacity !== 'number' && typeof capacity !== 'string')
  )
    return 3;
  const spaces = Number(capacity);
  if (!Number.isInteger(spaces) || spaces <= 0) return 3;
  return spaces <= 2 ? 1 : spaces <= 4 ? 2 : 3;
}

export function buildParkingModels(
  points: ParkingPoint[],
  selectedId?: string,
): ParkingModel[] {
  const models: ParkingModel[] = [];
  for (const point of [...points].sort((a, b) => a.id.localeCompare(b.id))) {
    const kind = parkingModelKind(point);
    if (!kind) continue;
    models.push({
      point,
      members: [point],
      longitude: point.longitude,
      latitude: point.latitude,
      kind,
      standCount: standCount(point, kind),
      covered: parkingModelHasCover(
        point.properties.bicycle_pa,
        point.properties.covered,
      ),
      selected: point.id === selectedId,
    });
  }
  return models;
}

/** Screen-space rows keep every 44px button reachable, regardless of bearing. */
export function parkingModelButtonOffset(
  index: number,
  count: number,
): [number, number] {
  const columns = Math.min(count, 4);
  const row = Math.floor(index / columns);
  const rowCount = Math.min(columns, count - row * columns);
  return [((index % columns) - (rowCount - 1) / 2) * 46, 26 + row * 46];
}
