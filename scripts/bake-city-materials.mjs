// Tileable relief for Edinburgh's close-up surfaces. Pack three independent
// scalar fields in RGB. The web renderer uses hardware mipmaps so mortar and
// slate laps average away as the camera pulls back.
import { hash, noise, fract } from './surface-noise.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sharp = createRequire(require.resolve('next/package.json'))('sharp');
const size = 512;
const pixels = new Uint8ClampedArray(size * size * 3);

const line = (d, width) => Math.max(0, 1 - Math.abs(d) / width);

for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const offset = (y * size + x) * 3;
    const u = (x + 0.5) / size,
      v = (y + 0.5) / size;
    const grain = hash(x, y, 257);
    const grit = noise(u, v, 128) + 0.48 * grain;
    const stain =
      noise(u, v, 4) +
      0.68 * noise(u, v, 8) +
      0.5 * noise(u, v, 16) +
      0.37 * noise(u, v, 32) +
      0.3 * noise(u, v, 64) +
      0.24 * grit;

    // Staggered sandstone courses with unequal block widths and worn edges.
    const row = v * 16 + grit * 0.024;
    const course = (Math.floor(row) + 16) % 16;
    const col =
      u * 8 + (course % 2) * 0.5 + 0.17 * noise(u, v, 5) + 0.007 * grit;
    const stone = hash((Math.floor(col) + 8) % 8, course, 163);
    const h = fract(row),
      d = Math.abs(fract(col + 0.5) - 0.5);
    const recess = Math.max(line(d, 0.029), line(Math.min(h, 1 - h), 0.065));
    const bevel = line(1 - h - 0.06, 0.035) - line(h - 0.06, 0.041);
    pixels[offset] =
      128 + stone * 27 + 14 * grit + 16 * stain - 68 * recess + 22 * bevel;

    // Dark lap shadow, thin exposed edge, slight colour shift per slate.
    const strip = v * 28 + grit * 0.012;
    const slateRow = (Math.floor(strip) + 28) % 28;
    const slateCol =
      u * 20 +
      0.5 * (slateRow % 2) +
      0.08 * hash(0, slateRow, 103) +
      0.008 * grain;
    const slate = hash((Math.floor(slateCol) + 20) % 20, slateRow, 211);
    const t = fract(strip);
    const join = line(Math.abs(fract(slateCol + 0.5) - 0.5), 0.044);
    pixels[offset + 1] =
      128 +
      34 * slate +
      13 * grit +
      13 * stain +
      19 * (t - 0.5) +
      27 * line(1 - t, 0.08) -
      78 * line(t, 0.15) -
      47 * join;
    // Continuous stone patina and weathering on much larger flat decks.
    pixels[offset + 2] = 128 + stain * 48 + 16 * grain;
  }
}
const path = fileURLToPath(
  new URL('../public/textures/edinburgh-materials-v1.webp', import.meta.url),
);
await sharp(Buffer.from(pixels.buffer), {
  raw: { width: size, height: size, channels: 3 },
})
  .webp({ quality: 87, effort: 6, smartSubsample: true })
  .toFile(path);
