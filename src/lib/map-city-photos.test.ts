import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { prepareCityWalls } from './edinburgh-wall-runs';
import { decodeEdinburghMesh } from './edinburgh-mesh';
import { wallVertexStride as stride } from './map-aerial-walls';
import { princesStreetCornice } from './princes-street-architecture';

const quad = [0, 1, 2, 0, 2, 3];
const wall = (width: number, top: number, material = 0) => {
  const position = (x: number, z: number) => [
    x * 20,
    0,
    z * 10,
    x * 16,
    z * 16,
    1024,
    material,
    (top - z) * 16,
    2,
    -1,
    -12,
    -12,
  ];
  return new Int16Array([
    ...position(0, -10),
    ...position(width, -10),
    ...position(width, top),
    ...position(0, top),
  ]);
};

it('reserves a whole bay run on a bare façade, preserving the footprint, material and index order', () => {
  for (const type of [0, 2]) {
    const v = wall(8, 10, type);
    const original = v.slice();
    const indices = new Uint16Array(quad);
    expect(prepareCityWalls(v, indices, stride)).toBe(indices);
    for (let i = 0; i < 4; i++) {
      expect(v[i * stride + 6]).toBe(-(256 + type / 2));
      expect(v.slice(i * stride, i * stride + 6)).toEqual(
        original.slice(i * stride, i * stride + 6),
      );
    }
  }
});

it('keeps original attributes when a different wall reuses a corner', () => {
  const data = wall(8, 10);
  const before = data.slice();
  const indices = new Uint16Array([...quad, 0, 1, 2]);
  prepareCityWalls(data, indices, stride);
  expect(data).toEqual(before);
});

it('leaves small, industrial, gabled, special and already modelled walls alone', () => {
  const castle = wall(9, 10);
  for (let i = 0; i < castle.length; i += stride) castle[i + 9] = -4;
  const gable = wall(9, 10);
  gable[2 * stride + 4] += 5 * 16;
  const modeled = wall(9, 10);
  modeled[stride * 2 + 7] = 16;
  for (const data of [
    wall(3, 8),
    wall(6, 5),
    wall(10, 12, 1),
    wall(65, 14),
    castle,
    gable,
    modeled,
  ]) {
    const copy = data.slice();
    const indices = new Uint32Array(quad);
    expect(prepareCityWalls(data, indices, stride)).toBe(indices);
    expect(data).toEqual(copy);
  }
});

it('aligns only the calibrated fronts in the shipped Waverley tile, keeping other recessed glass intact', () => {
  const raw = gunzipSync(
    readFileSync('public/data/edinburgh-buildings/meshes/32187/20422.bin.gz'),
  );
  const { walls } = decodeEdinburghMesh(
    new Uint8Array(raw).buffer,
    32187,
    20422,
  );
  const kinds = new Set<number>();
  const uv: number[] = [];
  const v = walls.vertices;
  let errors = 0,
    openings = 0;
  for (let i = 0; i < walls.indices.length; i += 3) {
    const a = walls.indices[i] * stride;
    if (v[a + 9] === 2) openings++;
    if (v[a + 9] > -5) continue;
    kinds.add(v[a + 9]);
    for (let j = i; j < i + 3; j++) {
      const k = walls.indices[j] * stride;
      if (v[k + 9] !== v[a + 9]) errors++;
      if (v[k + 9] !== -5 || v[k + 7] !== 0) continue;
      const u = v[k + 10] / 8192;
      uv.push(u);
      if (Math.abs(v[k + 2] / 10 - princesStreetCornice(u)) > 0.15) errors++;
      if (Math.abs(v[k + 11] / 8192 - (91 - v[k + 2] / 10) / 25) > 0.0001)
        errors++;
    }
  }
  expect(kinds).toEqual(new Set([-5, -6, -7]));
  expect(errors).toBe(0);
  expect(openings).toBeGreaterThan(100);
  expect(Math.min(...uv)).toBeCloseTo(0, 2);
  expect(Math.max(...uv)).toBeCloseTo(1, 2);
});
