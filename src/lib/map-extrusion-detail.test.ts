import { MercatorCoordinate, type GeoJSONFeature } from 'maplibre-gl';
import { expect, test } from 'vitest';
import { extrusionSurfaces } from './map-extrusion-detail';

const center = MercatorCoordinate.fromLngLat([-0.1122, 51.4993]);
const metre = center.meterInMercatorCoordinateUnits();
function point(x: number, y: number) {
  return new MercatorCoordinate(center.x + x * metre, center.y + y * metre)
    .toLngLat()
    .toArray();
}
function square(x = 0, y = 0, w = 12) {
  return [
    point(x, y),
    point(x + w, y),
    point(x + w, y + w),
    point(x, y + w),
    point(x, y),
  ];
}

function building(
  rings = [square()],
  properties: Record<string, unknown> = {},
): Pick<GeoJSONFeature, 'geometry' | 'properties'> {
  return {
    geometry: { type: 'Polygon', coordinates: rings },
    properties: { render_height: 12, ...properties },
  };
}

function surfaces(...features: ReturnType<typeof building>[]) {
  const { instances } = extrusionSurfaces(features, center, () => 37);
  const spans = Array.from({ length: instances.length / 12 }, (_, i) =>
    instances.subarray(i * 12, i * 12 + 12),
  );
  return {
    walls: spans.filter((s) => s[8] < 0),
    bands: spans.filter((s) => s[8] >= 0),
  };
}

test('native heights, mapped storey count and colours are anchored to the same ground plane', () => {
  const { walls, bands } = surfaces(
    building([square()], {
      'building:material': 'brick',
      'building:levels': '3',
      'roof:colour': '#336699',
    }),
  );
  expect(walls).toHaveLength(4);
  expect(walls[0].slice(4, 8)).toEqual(new Float32Array([37, 12, 12, 4]));
  expect(walls[0][10]).toBe(1);
  expect(bands).toHaveLength(1);
  expect(bands[0].slice(8)).toEqual(new Float32Array([0.2, 0.4, 0.6, 49]));
  const office = surfaces(
    building(undefined, { material: 'glass', levels: 50 }),
  );
  expect(office.walls[0][7]).toBe(-3);
});

test('courtyard faces turn inward and the roof leaves the centre open', () => {
  const outer = square(0, 0, 24);
  const inner = square(6, 6, 12);
  const { walls, bands } = surfaces(building([outer, inner]));
  expect(walls).toHaveLength(8);
  expect(Math.abs(walls[0][8])).toBeLessThan(Math.abs(walls[4][8]));
  expect(bands).toHaveLength(4);
  const units = metre * 2 ** 16 * 8192;
  const area = bands.reduce(
    (sum, [left, top, right, , , bottom]) =>
      sum + (right - left) * (bottom - top),
    0,
  );
  expect(area / (units * units)).toBeCloseTo(24 ** 2 - 12 ** 2, 1);
  const reversed = surfaces(building([outer, [...inner].reverse()]));
  const lighting = (spans: Float32Array[]) => spans.slice(4).map((s) => s[8]);
  expect(lighting(reversed.walls).reverse()).toEqual(lighting(walls));
});

test('repeat tile fragments do not darken a wall or roof, even with reversed winding', () => {
  const { walls, bands } = surfaces(
    building(),
    building(),
    building([square().reverse()]),
  );
  expect(walls).toHaveLength(4);
  expect(bands).toHaveLength(1);
  const multi = surfaces({
    geometry: {
      type: 'MultiPolygon',
      coordinates: [[square()], [square(32, 32)]],
    },
    properties: { render_height: 12 },
  });
  expect(multi.walls).toHaveLength(8);
  expect(multi.bands).toHaveLength(2);
});

test('keeps plain or elevated structures, unmeasured heights and missing terrain on the native path', () => {
  const ignored = [
    { building: 'garage' },
    { class: 'church' },
    { hide_3d: true },
    { render_min_height: 2 },
    { render_height: 1 },
    { render_height: 180 },
    { render_height: NaN },
    { render_height: '14' },
  ];
  expect(surfaces(...ignored.map((p) => building(undefined, p)))).toEqual({
    bands: [],
    walls: [],
  });
  expect(
    extrusionSurfaces([building()], center, () => null).instances,
  ).toHaveLength(0);
});

test('caps uploads and reuses the staging buffer when many buildings fill a phone screen', () => {
  const buffer = new Float32Array(12 * 9);
  const result = extrusionSurfaces(
    [building(), building([square(20)]), building([square(40)])],
    center,
    () => 0,
    buffer,
  );
  expect(result.instances.buffer).toBe(buffer.buffer);
  expect(result.instances).toHaveLength(buffer.length);
  const many = Array.from({ length: 700 }, (_, i) =>
    building([
      square((i % 32) * 30, Math.floor(i / 32) * 30, 24),
      square((i % 32) * 30 + 6, Math.floor(i / 32) * 30 + 6, 12),
    ]),
  );
  const { instances } = extrusionSurfaces(many, center, () => 0);
  expect(instances.byteLength).toBeLessThanOrEqual(192 * 1024);
  expect(instances.every(Number.isFinite)).toBe(true);
});
