import type { EdinburghTransform } from './edinburgh-mesh';

type FacadePhotos = {
  transform: EdinburghTransform;
  photoWall: (
    x: number,
    y: number,
    dx: number,
    dy: number,
  ) =>
    | {
        x: number;
        y: number;
        dx: number;
        dy: number;
        length: number;
        top: number;
        bottom: number;
        side: number;
      }
    | undefined;
};
type Indices = Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;

/** v4 walls are emitted as vertical strips of quads. The first pair starts
 * below ground, the last reaches the eave. On photographed spans, keep
 * those four surveyed corners and drop the inferred sills and recesses
 * between them. Every other detailed opening keeps its original geometry.
 * For plain, tall walls, retain the span for fitting whole bays in the shader. */
export function prepareCityWalls(
  v: Int16Array,
  indices: Indices,
  stride: number,
  photos?: FacadePhotos,
) {
  const [ox, oy, step] = photos?.transform ?? [0, 0, 0];
  const at = (i: number) => indices[i] * stride;
  // The encoder deduplicates identical vertices across the entire tile.
  // Only repurpose attributes whose every reference is inside this run.
  const uses = new Uint32Array(v.length / stride);
  for (let i = 0; i < indices.length; i++) uses[indices[i]]++;
  const shared = (first: number, end: number) => {
    for (let i = first; i < end; i++) uses[indices[i]]--;
    let outside = false;
    for (let i = first; i < end; i++)
      if (uses[indices[i]]) {
        outside = true;
        break;
      }
    for (let i = first; i < end; i++) uses[indices[i]]++;
    return outside;
  };
  const base = (i: number) =>
    v[at(i) + 4] === -160 && v[at(i + 1) + 4] === -160;
  const start = (i: number) => v[at(i) + 3] === 0 && base(i);
  let read = 0,
    write = 0;
  for (let i = 0; i + 5 < indices.length;) {
    const first = i;
    i += 6;
    if (!start(first)) continue;
    const a = at(first);
    const type = v[a + 6];
    if ((type !== 0 && type !== 2) || v[a + 9] < -2 || v[a + 9] > 0) continue;
    let bare = true;
    let low = Infinity,
      high = -Infinity;
    let aligned = true;
    // A strip can contain several recessed openings. Never change an
    // incomplete run, a raised base, a gable or a special castle surface.
    for (let j = first; ; j += 6) {
      if (j > first && !base(j)) bare = false;
      if (
        indices[j] !== indices[j + 3] ||
        indices[j + 2] !== indices[j + 4] ||
        v[at(j) + 6] !== type
      )
        aligned = false;
      if (v[at(j + 2) + 7] === 0 && v[at(j + 5) + 7] === 0) {
        const l = v[at(j + 5) + 4],
          r = v[at(j + 2) + 4];
        low = Math.min(low, l, r);
        high = Math.max(high, l, r);
      } else bare = false;
      // The distance along a strip is quantised to 1/16 m. A short
      // first piece can end at zero too. Keep its shared vertex in the
      // same run so the two ends never interpolate different bay widths.
      if (
        i + 5 >= indices.length ||
        (start(i) && indices[j + 1] !== indices[i])
      )
        break;
      i += 6;
    }
    const b = at(i - 4);
    const width = v[b + 3];
    if (
      !aligned ||
      low === Infinity ||
      width < 1 ||
      v[b + 7] !== 0 ||
      v[at(i - 1) + 7] !== 0
    )
      continue;
    const plane =
      photos && v[b + 2] > 740
        ? photos.photoWall(
            ox + v[a] * step,
            oy + v[a + 1] * step,
            (v[b] - v[a]) * step,
            (v[b + 1] - v[a + 1]) * step,
          )
        : undefined;
    // Fit inferred bays only to multi-storey street frontages. Exclude
    // narrow ends, sheds, very wide halls, towers and strongly raked eaves.
    const units = 16; // v4 distances per metre
    if (
      !plane &&
      (!bare ||
        width < 5.5 * units ||
        width > 52 * units ||
        low < 6.25 * units ||
        high > 28 * units ||
        high - low > 2.75 * units)
    )
      continue;
    if (shared(first, i)) continue;
    // Negative type encodes the length in sixteenths of a metre. Preserve
    // the original modern/stone choice in the low bit.
    const tag = -(width * 2 + Number(type === 2));
    if (!plane) {
      for (let j = first; j < i; j++) v[at(j) + 6] = tag;
      continue;
    }
    if (write !== read) indices.copyWithin(write, read, first);
    write += first - read;
    let panel = first;
    for (let j = first; j < i; j += 6) {
      if (v[at(j + 2) + 7] !== 0 || v[at(j + 5) + 7] !== 0) continue;
      const left = indices[panel],
        right = indices[panel + 1],
        top = indices[j + 2],
        end = indices[j + 5];
      for (const vertex of [left, right, top, end]) {
        const k = vertex * stride;
        const x = ox + v[k] * step - plane.x,
          y = oy + v[k + 1] * step - plane.y;
        const u = (x * plane.dx + y * plane.dy) / plane.length ** 2;
        const t = (plane.top - v[k + 2] * 0.1) / (plane.top - plane.bottom);
        v[k + 6] = tag;
        // Reuse the joint channels for high-precision UVs only on these walls.
        v[k + 9] = -5 - plane.side;
        v[k + 10] = Math.round(u * 8192);
        v[k + 11] = Math.round(t * 8192);
      }
      indices.set([left, right, top, left, top, end], write);
      write += 6;
      panel = j + 6;
    }
    read = i;
  }
  if (read === write) return indices;
  indices.copyWithin(write, read);
  return indices.slice(0, indices.length - read + write);
}
