import { edinburghMeshLayout, edinburghMeshZoom } from './edinburgh-mesh';
import { unpackEdinburghTile } from './edinburgh-packed-tile';

export const edinburghOverviewZoom = 14;
export const edinburghCityOverviewZoom = 13;
const span = 2 ** (edinburghMeshZoom - edinburghOverviewZoom);
export const edinburghOverviewChildCount = span ** 2;
export const edinburghOverviewHeaderBytes = edinburghOverviewChildCount * 8;

export function edinburghOverviewChild(
  x: number,
  y: number,
  childZoom = edinburghMeshZoom,
  parentZoom = edinburghOverviewZoom,
) {
  const span = 2 ** (childZoom - parentZoom);
  return {
    parent: `${Math.floor(x / span)}/${Math.floor(y / span)}`,
    slot: (y % span) * span + (x % span),
  };
}

export function decodeEdinburghOverview(
  bytes: ArrayBuffer,
  x: number,
  y: number,
  zoom = edinburghOverviewZoom,
) {
  return unpackEdinburghTile(
    bytes,
    edinburghMeshLayout(x, y, zoom, edinburghOverviewHeaderBytes),
  );
}

export type EdinburghOverviewMesh = ReturnType<typeof decodeEdinburghOverview>;
export type MeshDrawRange = { first: number; count: number };

/** Skip children already drawn at full detail. Keep adjacent ranges together. */
export function edinburghOverviewRanges(ends: Uint32Array, covered: number) {
  const ranges: MeshDrawRange[] = [];
  let first = 0;
  for (const [slot, end] of ends.entries()) {
    if (!(covered & (1 << slot)) && end > first) {
      const last = ranges.at(-1);
      if (last && last.first + last.count === first)
        last.count = end - last.first;
      else ranges.push({ first, count: end - first });
    }
    first = end;
  }
  return ranges;
}
