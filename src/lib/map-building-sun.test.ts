import { MercatorCoordinate } from 'maplibre-gl';
import { expect, it, vi } from 'vitest';
import { buildingSunFrame, createBuildingSun } from './map-building-sun';
import { roofTileExtent, wallOriginTile } from './map-aerial-roof-geometry';
import { parkingSun } from './parking-model-shaders';

const center = MercatorCoordinate.fromLngLat([-3.19, 55.95]);
const metres = center.meterInMercatorCoordinateUnits();
const tiles = 2 ** wallOriginTile.z;
const local = (x: number, y: number) => [
  (x * tiles - wallOriginTile.x) * roofTileExtent,
  (y * tiles - wallOriginTile.y) * roofTileExtent,
];

it.each([17, 18, 20])(
  'aligns a %s light-space box, rendered terrain and the parking shadows',
  (zoom) => {
    const frame = buildingSunFrame(center, 67, zoom);
    const [west, north, east, south] = frame.bounds;
    const [x, y] = local(west, north);
    expect(frame.area[0]).toBeCloseTo(x, 4);
    expect(frame.area[1]).toBeCloseTo(y, 4);
    expect(frame.area[2]).toBeCloseTo(
      (east - west) * tiles * roofTileExtent,
      4,
    );
    const m = frame.matrix;
    const light = (x: number, y: number, z: number) =>
      [0, 1, 2].map(
        (row) => m[row] * x + m[4 + row] * y + m[8 + row] * z + m[12 + row],
      );
    const min = light(x, y, 67);
    const [r, b] = local(east, south);
    const max = light(r, b, 67);
    expect(min[0]).toBeCloseTo(-1, 4);
    expect(min[1]).toBeCloseTo(-1, 4);
    expect(max[0]).toBeCloseTo(1, 4);
    expect(max[1]).toBeCloseTo(1, 4);
    const unit = metres * tiles * roofTileExtent;
    const lit = light(
      x + unit * parkingSun[0],
      y - unit * parkingSun[1],
      67 + parkingSun[2],
    );
    expect(lit[0]).toBeCloseTo(min[0], 6);
    expect(lit[1]).toBeCloseTo(min[1], 6);
    expect(lit[2]).toBeLessThan(min[2]);
    expect(light(x, y, 0)[2]).toBeLessThan(1);
    expect(light(x, y, 252)[2]).toBeGreaterThan(-1);
  },
);

it('reuses the light-space grid between short drags and changes it between districts', () => {
  const near = new MercatorCoordinate(center.x + metres * 0.3, center.y);
  const far = new MercatorCoordinate(center.x + metres * 500, center.y);
  const frame = buildingSunFrame(center, 67, 17);
  expect(buildingSunFrame(near, 67, 17).key).toBe(frame.key);
  expect(buildingSunFrame(far, 67, 17).key).not.toBe(frame.key);
  expect(buildingSunFrame(center, 67, 19).key).not.toBe(frame.key);
});

it('releases all optional shadow resources if the depth target is unavailable', () => {
  const gl = {
    createTexture: () => null,
    createFramebuffer: () => ({ id: 'framebuffer' }),
    createVertexArray: () => ({ id: 'array' }),
    deleteFramebuffer: vi.fn(),
    deleteTexture: vi.fn(),
    deleteVertexArray: vi.fn(),
    deleteProgram: vi.fn(),
  };
  const program = {} as WebGLProgram;
  expect(
    createBuildingSun(gl as unknown as WebGL2RenderingContext, program),
  ).toBeNull();
  expect(gl.deleteProgram).toHaveBeenCalledWith(program);
  expect(gl.deleteFramebuffer).toHaveBeenCalledWith({ id: 'framebuffer' });
  expect(gl.deleteVertexArray).toHaveBeenCalledWith({ id: 'array' });
});
