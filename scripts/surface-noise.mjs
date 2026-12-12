// Signed, repeatable hash and smooth periodic value noise.
export function hash(x, y, salt) {
  let h = Math.imul(x, 1735301) ^ Math.imul(y, 1214579) ^ salt;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) / 2147483648;
}
export function noise(u, v, n, seed = 731) {
  const x = Math.floor(u * n),
    y = Math.floor(v * n);
  const fade = (t) => t * t * (3 - 2 * t);
  const s = fade(u * n - x),
    t = fade(v * n - y);
  const at = (i, j) => hash((x + i) % n, (y + j) % n, seed + n);
  return (
    (1 - t) * ((1 - s) * at(0, 0) + s * at(1, 0)) +
    t * ((1 - s) * at(0, 1) + s * at(1, 1))
  );
}
export const fract = (x) => x - Math.floor(x);
