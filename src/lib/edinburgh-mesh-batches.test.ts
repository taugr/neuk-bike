import { expect, it, vi } from 'vitest';
import {
  buildingClipPlanes,
  createBuildingDraw,
  groupBuildingTriangles,
  visibleBuildingRanges,
} from './edinburgh-mesh-batches';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const clip = buildingClipPlanes(identity);

it.each([Uint16Array, Uint32Array])(
  'partitions %s indices without cutting or duplicating triangles',
  (Indices) => {
    const data = new Int16Array([
      3100, 0, 0, 3102, 0, 0, 3102, 1, 0, -3100, 0, 0, -3098, 0, 0, -3098, 1, 0,
      0, 0, 0, 1, 1, 0, 1, 0, 0,
    ]);
    const indices = new Indices([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const groups = groupBuildingTriangles(data, indices, 3, [0, 0, 4]);
    expect([...indices]).toEqual([3, 4, 5, 6, 7, 8, 0, 1, 2]);
    expect(visibleBuildingRanges(groups, clip)).toEqual([
      { first: 3, count: 3 },
    ]);
    expect(visibleBuildingRanges(groups, [])).toEqual([{ first: 0, count: 9 }]);
    const shifted = [...identity];
    shifted[12] = -3100 * 4;
    expect(visibleBuildingRanges(groups, buildingClipPlanes(shifted))).toEqual([
      { first: 6, count: 3 },
    ]);
  },
);

it('keeps a tall roof entering a pitched view even when the base and cell centre are offscreen', () => {
  const matrix = [...identity];
  matrix[9] = 0.2;
  const data = new Int16Array([0, -5, 0, 1, -5, 0, 1, -5, 250]);
  const groups = groupBuildingTriangles(
    data,
    new Uint16Array([0, 1, 2]),
    3,
    [0, 0, 1],
  );
  expect(visibleBuildingRanges(groups, clip)).toEqual([]);
  expect(visibleBuildingRanges(groups, buildingClipPlanes(matrix))).toEqual([
    { first: 0, count: 3 },
  ]);
});

it('respects overview child masks when merging visible neighbours', () => {
  const indices = new Uint16Array([0, 1, 2, 0, 2, 1, 2, 1, 0, 2, 0, 1]);
  const vertices = new Int16Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const ends = new Uint32Array([3, 3, 6, 9, 12]);
  const groups = groupBuildingTriangles(vertices, indices, 3, [0, 0, 8], ends);
  expect([...indices]).toEqual([0, 1, 2, 0, 2, 1, 2, 1, 0, 2, 0, 1]);
  const active = [
    { first: 0, count: 3 },
    { first: 6, count: 6 },
  ];
  expect(visibleBuildingRanges(groups, clip, active)).toEqual(active);
  expect(visibleBuildingRanges(groups, clip, [])).toEqual([]);
});

it.each([
  [5123, 2],
  [5125, 4],
])(
  'submits the same visible ranges with and without multi-draw (%i)',
  (type, bytes) => {
    const ranges = [
      { first: 6, count: 3 },
      { first: 21, count: 12 },
    ];
    const drawElements = vi.fn(),
      multiDrawElementsWEBGL = vi.fn();
    const context = {
      TRIANGLES: 4,
      UNSIGNED_INT: 5125,
      drawElements,
      getExtension: () => ({ multiDrawElementsWEBGL }),
    };
    createBuildingDraw(context as unknown as WebGL2RenderingContext)(
      type,
      ranges,
    );
    const [mode, counts, , indexType, offsets, , length] =
      multiDrawElementsWEBGL.mock.calls[0];
    expect(drawElements).not.toHaveBeenCalled();
    expect(length).toBe(2);
    createBuildingDraw({
      ...context,
      getExtension: () => null,
    } as unknown as WebGL2RenderingContext)(type, ranges);
    expect(drawElements.mock.calls).toEqual(
      ranges.map((r) => [4, r.count, type, r.first * bytes]),
    );
    expect(drawElements.mock.calls).toEqual(
      ranges.map((_, i) => [mode, counts[i], indexType, offsets[i]]),
    );
  },
);
