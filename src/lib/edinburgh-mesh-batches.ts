import type { EdinburghTransform } from './edinburgh-mesh';
import type { MeshDrawRange } from './edinburgh-overview-mesh';

export function edinburghPosition(
  data: Int16Array,
  start: number,
  [x, y, step]: EdinburghTransform,
): [number, number, number] {
  return [
    x + data[start] * step,
    y + data[start + 1] * step,
    data[start + 2] / 10,
  ];
}

export type BuildingBatch = MeshDrawRange & {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
};

type Indices = Uint16Array | Uint32Array;

// Interleave four bits of X and Y (Morton order). Neighbouring blocks
// usually form one draw range even when the camera rotates.
const interleave = [0, 1, 4, 5, 16, 17, 20, 21, 64, 65, 68, 69, 80, 81, 84, 85];

function groupIndices(
  vertices: Int16Array,
  indices: Indices,
  stride: number,
  step: number,
  childEnds?: Uint32Array,
) {
  // Detail spans 8192 packed units, about 342 m. The two overview levels
  // both span 32768 packed units and already have contiguous child indices.
  // Sort *within* those children so their replacement masks remain exact.
  const side = childEnds ? 4 : indices.length < 24000 ? 8 : 16;
  const width = childEnds ? 32768 : 8192;
  const childrenAcross = childEnds ? (step === 4 ? 4 : 2) : 1;
  const extent = width / childrenAcross;
  const cells = new Uint8Array(indices.length / 3);
  const offsets = new Uint32Array((childEnds?.length ?? 1) * side * side);
  const cell = (sum: number, origin: number) =>
    Math.max(
      0,
      Math.min(
        side - 1,
        Math.floor(((sum - 3 * origin) * side) / (3 * extent)),
      ),
    );
  let first = 0;
  for (let slot = 0; slot < (childEnds?.length ?? 1); slot++) {
    const end = childEnds?.[slot] ?? indices.length;
    const left = (slot % childrenAcross) * extent - width / 2;
    const top = Math.floor(slot / childrenAcross) * extent - width / 2;
    for (let i = first; i < end; i += 3) {
      const a = indices[i] * stride,
        b = indices[i + 1] * stride,
        c = indices[i + 2] * stride;
      const x = cell(vertices[a] + vertices[b] + vertices[c], left);
      const y = cell(vertices[a + 1] + vertices[b + 1] + vertices[c + 1], top);
      const bucket = slot * side * side + interleave[x] + interleave[y] * 2;
      cells[i / 3] = bucket;
      offsets[bucket] += 3;
    }
    first = end;
  }
  let cursor = 0;
  for (let i = 0; i < offsets.length; i++) {
    const length = offsets[i];
    offsets[i] = cursor;
    cursor += length;
  }
  const source = indices.slice();
  for (let i = 0; i < source.length; i += 3) {
    const bucket = cells[i / 3];
    const to = offsets[bucket];
    indices[to] = source[i];
    indices[to + 1] = source[i + 1];
    indices[to + 2] = source[i + 2];
    offsets[bucket] += 3;
  }
  return offsets;
}

export function groupBuildingTriangles(
  vertices: Int16Array,
  indices: Indices,
  stride: number,
  [x, y, step]: EdinburghTransform,
  childEnds?: Uint32Array,
) {
  const batches: BuildingBatch[] = [];
  if (!indices.length) return batches;
  const ends = groupIndices(vertices, indices, stride, step, childEnds);
  let first = 0;
  for (const end of ends) {
    if (end === first) continue;
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (let i = first; i < end; i++) {
      const start = stride * indices[i];
      const a = vertices[start],
        b = vertices[start + 1],
        c = vertices[start + 2];
      minX = Math.min(minX, a);
      minY = Math.min(minY, b);
      minZ = Math.min(minZ, c);
      maxX = Math.max(maxX, a);
      maxY = Math.max(maxY, b);
      maxZ = Math.max(maxZ, c);
    }
    batches.push({
      first,
      count: end - first,
      minX: x + minX * step,
      minY: y + minY * step,
      minZ: minZ / 10,
      maxX: x + maxX * step,
      maxY: y + maxY * step,
      maxZ: maxZ / 10,
    });
    first = end;
  }
  return batches;
}

type Plane = [number, number, number, number];

export function buildingClipPlanes(matrix: ArrayLike<number>) {
  const planes: Plane[] = [];
  // Clip before the perspective divide. Pad the screen edges slightly for
  // rounding at high zoom. Leave the near and far planes to the depth buffer.
  for (const row of [0, 1]) {
    for (const side of [-1, 1]) {
      planes.push([
        1.01 * matrix[3] + side * matrix[row],
        1.01 * matrix[7] + side * matrix[row + 4],
        1.01 * matrix[11] + side * matrix[row + 8],
        1.01 * matrix[15] + side * matrix[row + 12],
      ]);
    }
  }
  return planes;
}

/** Reject only boxes wholly outside a clip plane. The bounds use actual
 * vertices, including the height of spires and the overhang of long roofs. */
export function visibleBuildingRanges(
  batches: readonly BuildingBatch[],
  planes: readonly Plane[],
  active?: readonly MeshDrawRange[],
) {
  return matchingBuildingRanges(batches, active, (box) => {
    for (const [a, b, c, d] of planes) {
      if (
        a * (a >= 0 ? box.maxX : box.minX) +
          b * (b >= 0 ? box.maxY : box.minY) +
          c * (c >= 0 ? box.maxZ : box.minZ) +
          d <
        0
      )
        return false;
    }
    return true;
  });
}

/** Child masks must be identical for rendering and parking sight lines. */
export function matchingBuildingRanges(
  batches: readonly BuildingBatch[],
  active: readonly MeshDrawRange[] | undefined,
  matches: (box: BuildingBatch) => boolean,
) {
  const visible: MeshDrawRange[] = [];
  let range = 0;
  for (const box of batches) {
    if (active) {
      while (
        range < active.length &&
        active[range].first + active[range].count <= box.first
      )
        range++;
      if (range === active.length) break;
      if (active[range].first > box.first) continue;
    }
    if (!matches(box)) continue;
    const previous = visible.at(-1);
    if (previous && previous.first + previous.count === box.first)
      previous.count += box.count;
    else visible.push({ first: box.first, count: box.count });
  }
  return visible;
}

// One indexed submission per visible tile surface where supported. The
// regular WebGL2 path uses identical byte offsets on older mobile GPUs.
export function createBuildingDraw(gl: WebGL2RenderingContext) {
  const multi = gl.getExtension('WEBGL_multi_draw');
  // There are at most 256 spatial cells, and adjacent ranges already merged.
  const counts = new Int32Array(128),
    offsets = new Int32Array(128);
  return (type: GLenum, ranges: readonly MeshDrawRange[]) => {
    const bytes = type === gl.UNSIGNED_INT ? 4 : 2;
    if (multi && ranges.length > 1 && ranges.length <= counts.length) {
      for (let i = 0; i < ranges.length; i++) {
        counts[i] = ranges[i].count;
        offsets[i] = ranges[i].first * bytes;
      }
      multi.multiDrawElementsWEBGL(
        gl.TRIANGLES,
        counts,
        0,
        type,
        offsets,
        0,
        ranges.length,
      );
    } else {
      for (const { first, count } of ranges)
        gl.drawElements(gl.TRIANGLES, count, type, first * bytes);
    }
  };
}
