import { expect, it } from 'vitest';
import {
  blocksBuildingPrism,
  findClearBuildingBearing,
  parkingCameraOffset,
  type SightPoint,
  type SightSurface,
} from './map-building-occlusion';
import { isNearEdinburghBuildings } from './edinburgh-building-area';
import { groupBuildingTriangles } from './edinburgh-mesh-batches';

type BuildingTriangle = readonly [SightPoint, SightPoint, SightPoint];
function pack(
  triangles: BuildingTriangle[],
  transform: SightSurface['transform'] = [0, 0, 1],
): SightSurface {
  const [ox, oy, step] = transform;
  const stride = 3;
  const vertices = new Int16Array(
    triangles
      .flat()
      .flatMap(([x, y, z]) => [(x - ox) / step, (y - oy) / step, z * 10]),
  );
  const indices = Uint16Array.from(
    { length: triangles.length * 3 },
    (_, i) => i,
  );
  const batches = groupBuildingTriangles(vertices, indices, stride, transform);
  return { vertices, indices, stride, batches, transform };
}
const target = [0, 0, 1] as const;
const camera = [0, 50, 30] as const;
const wall: BuildingTriangle = [
  [-4, 10, 0],
  [4, 10, 0],
  [4, 10, 24],
];

it('accounts for the popup offset and target bearing when planning the view', () => {
  const camera = {
    pitch: 45,
    bearing: 0,
    zoom: 17,
    offset: [0, 0] as [number, number],
  };
  const [, centeredSouth, height] = parkingCameraOffset(camera, 600);
  const [east, south, shiftedHeight] = parkingCameraOffset(
    { ...camera, bearing: 90, offset: [0, 120] },
    600,
  );
  expect(south).toBeCloseTo(0);
  expect(east).toBeLessThan(0);
  expect(Math.abs(east)).toBeLessThan(centeredSouth);
  expect(shiftedHeight).toBe(height);
});

it('keeps the bearing when the visible parking has a building behind it', () => {
  expect(
    findClearBuildingBearing(target, [0, -50, 30], 180, [pack([wall])]),
  ).toBeNull();
});

it('turns to the nearest clear ray when a wall hides the selected parking', () => {
  expect(findClearBuildingBearing(target, camera, 0, [pack([wall])])).toBe(20);
});

it('keeps the current view when a roof hides the parking at every bearing', () => {
  const roof: BuildingTriangle[] = [
    [
      [-120, -120, 5],
      [120, -120, 5],
      [120, 120, 5],
    ],
    [
      [-120, -120, 5],
      [120, 120, 5],
      [-120, 120, 5],
    ],
  ];
  expect(findClearBuildingBearing(target, camera, 0, [pack(roof)])).toBeNull();
});

it('checks shifted packed tiles and ignores covered overview children', () => {
  const surface = pack([wall], [128, -62, 4]);
  expect(findClearBuildingBearing(target, camera, 0, [surface])).toBe(20);
  surface.ranges = [];
  expect(findClearBuildingBearing(target, camera, 0, [surface])).toBeNull();
  surface.ranges = [{ first: 0, count: 3 }];
  expect(findClearBuildingBearing(target, camera, 0, [surface])).toBe(20);
});

it('keeps rays behind the original view available while testing only intersected cells', () => {
  const south = pack([wall]);
  const across: BuildingTriangle = [
    [-20, -10, 0],
    [20, -10, 0],
    [20, -10, 24],
  ];
  const north = pack([across]);
  // A cell outside every possible camera segment should need no index reads.
  const far = pack([
    [
      [4000, 4000, 0],
      [8000, 4000, 0],
      [4000, 4000, 24],
    ],
  ]);
  Object.defineProperty(far, 'indices', {
    value: new Proxy(far.indices, {
      get() {
        throw new Error('Offscreen geometry read');
      },
    }),
  });
  expect(findClearBuildingBearing(target, camera, 0, [far, south, north])).toBe(
    20,
  );
  expect(
    findClearBuildingBearing(target, [0, -50, 30], 180, [far, south, north]),
  ).not.toBeNull();
});

it('ignores triangles at either endpoint and beyond the line of sight', () => {
  const planes: BuildingTriangle[] = [1, 30, 31].map((z) => [
    [-90, -90, z],
    [90, -90, z],
    [0, 140, z],
  ]);
  expect(
    findClearBuildingBearing(target, camera, 0, [pack(planes)]),
  ).toBeNull();
});

it('finds an OpenFreeMap wall and respects the open space under a raised building', () => {
  const rings: [number, number][][] = [
    [
      [-4, 10],
      [4, 10],
      [4, 20],
      [-4, 20],
      [-4, 10],
    ],
  ];
  expect(blocksBuildingPrism([0, 50, 24], { rings, base: 0, roof: 15 })).toBe(
    true,
  );
  expect(blocksBuildingPrism([0, 50, 24], { rings, base: 12, roof: 24 })).toBe(
    false,
  );
  expect(blocksBuildingPrism([0, -50, 24], { rings, base: 0, roof: 15 })).toBe(
    false,
  );
});

it('selects surveyed tiles around Edinburgh and standard terrain elsewhere', () => {
  expect(isNearEdinburghBuildings([-3.3975, 55.9905])).toBe(true);
  expect(isNearEdinburghBuildings([-3.1134, 55.9532])).toBe(true);
  expect(isNearEdinburghBuildings([44.5152, 40.1829])).toBe(false);
});
