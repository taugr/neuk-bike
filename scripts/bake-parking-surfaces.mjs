// Generate the close-up material and ground-shadow atlas from the same metre
// meshes used by the map. This is an offline build step, never a browser job.
import { hash, fract, noise } from './surface-noise.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  createParkingMesh,
  parkingVertexStride,
} from '../src/lib/parking-model-mesh.ts';
import {
  parkingModelCatalog,
  parkingShadowCell,
} from '../src/lib/parking-model-catalog.ts';
import {
  parkingShadowPlane,
  parkingSun,
} from '../src/lib/parking-model-shaders.ts';
import { parkingSurfaceMapFilename } from '../src/lib/parking-surface-map.ts';

const require = createRequire(import.meta.url);
const sharp = createRequire(require.resolve('next/package.json'))('sharp');
const texture = (name) =>
  fileURLToPath(new URL('../public/textures/' + name, import.meta.url));
const cellSize = 128;
const atlasSize = 8 * cellSize;
const atlas = Buffer.alloc(atlasSize * atlasSize);
const size = cellSize * 4;
const raw = { width: size, height: size, channels: 1 };
const stride = parkingVertexStride;

function put(cell, pixels) {
  const origin =
    Math.floor(cell / 8) * cellSize * atlasSize + (cell % 8) * cellSize;
  for (let y = 0; y < cellSize; y++) {
    atlas.set(
      pixels.subarray(y * cellSize, (y + 1) * cellSize),
      origin + y * atlasSize,
    );
  }
}

// Project the silhouette onto a horizontal plane. Take the maximum over
// overlapping triangles so joints never multiply the shadow density.
function project(mask, vertices, dx, dy, ambient, glass, plane) {
  const [west, south, width, depth] = plane;
  const scaleX = size / width,
    scaleY = size / depth;
  const xy = new Float32Array(6);
  for (let i = 0; i < vertices.length; i += 3 * stride) {
    let height = 0;
    for (let j = 0; j < 3; j++) {
      const base = i + j * stride;
      const z = vertices[base + 2];
      xy[j * 2] = (vertices[base] - west + z * dx) * scaleX;
      xy[j * 2 + 1] = (vertices[base + 1] - south + z * dy) * scaleY;
      height += z / 3;
    }
    const [x0, y0, x1, y1, x2, y2] = xy;
    const left = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const right = Math.min(size, Math.ceil(Math.max(x0, x1, x2)));
    const top = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const bottom = Math.min(size, Math.ceil(Math.max(y0, y1, y2)));
    const ax = x1 - x0,
      ay = y1 - y0,
      bx = x2 - x0,
      by = y2 - y0;
    const determinant = ax * by - bx * ay;
    if (Math.abs(determinant) < 1e-6) continue;
    const power = Math.round(
      (glass ? 54 : 255) / (ambient ? 1 + height * 2.7 : 1),
    );
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const px = x + 0.5 - x0,
          py = y + 0.5 - y0;
        const u = (px * by - py * bx) / determinant;
        const v = (py * ax - px * ay) / determinant;
        if (u >= 0 && v >= 0 && u + v <= 1) {
          const index = y * size + x;
          mask[index] = Math.max(mask[index], power);
        }
      }
    }
  }
}

async function bake(mesh, plane) {
  const ambient = Buffer.alloc(size * size);
  project(ambient, mesh.opaque, 0, 0, true, false, plane);
  const cast = new Uint16Array(size * size);
  const mask = Buffer.alloc(size * size);
  const samples = 24;
  for (let i = 0; i < samples; i++) {
    mask.fill(0);
    const spread = 0.052 * Math.sqrt(i / samples);
    const dx = -parkingSun[0] / parkingSun[2] + Math.cos(i * 2.4) * spread;
    const dy = -parkingSun[1] / parkingSun[2] + Math.sin(i * 2.4) * spread;
    project(mask, mesh.opaque, dx, dy, false, false, plane);
    project(mask, mesh.glass, dx, dy, false, true, plane);
    for (let p = 0; p < mask.length; p++) cast[p] += mask[p];
  }
  const soft = await sharp(ambient, { raw })
    .blur((0.08 * size) / Math.sqrt(plane[2] * plane[3]))
    .greyscale()
    .raw()
    .toBuffer();
  for (let p = 0; p < mask.length; p++) {
    mask[p] = Math.min(
      255,
      Math.round((cast[p] * 0.35) / samples + soft[p] * 0.48),
    );
  }
  const pixels = await sharp(mask, { raw })
    .greyscale()
    .resize(cellSize, cellSize)
    .blur(0.58)
    .raw()
    .toBuffer();
  // Drop a single low alpha bit in the masks. Keep a four-texel transparent
  // border so the deepest sampled mip has a full clear texel on each edge.
  for (let y = 0; y < cellSize; y++)
    for (let x = 0; x < cellSize; x++) {
      const index = y * cellSize + x;
      pixels[index] =
        x < 4 || y < 4 || x >= cellSize - 4 || y >= cellSize - 4
          ? 0
          : pixels[index] & 254;
    }
  return pixels;
}

for (const { kind } of parkingModelCatalog) {
  for (const standCount of kind === 'stands' ? [1, 2, 3] : [3]) {
    for (const covered of [false, true]) {
      const cell = parkingShadowCell(kind, covered, standCount);
      if (cell >= 58) throw new Error('No free shadow cells');
      const mesh = createParkingMesh(kind, covered, false, false, {
        standCount,
      });
      if (mesh.shadow.length)
        put(
          cell,
          await bake(mesh, parkingShadowPlane(kind, covered, standCount)),
        );
    }
  }
}

// The last atlas row also holds small, wrapping material swatches. Build
// them here to pay for the grain and leaf detail once, outside the browser.
const swatch = (sample) => {
  const pixels = new Uint8ClampedArray(cellSize * cellSize);
  for (let y = 0; y < cellSize; y++)
    for (let x = 0; x < cellSize; x++) {
      const u = (x + 0.5) / cellSize,
        v = (y + 0.5) / cellSize;
      pixels[y * cellSize + x] = sample(u, v, hash(x, y, 154));
    }
  return pixels;
};
put(
  58,
  swatch((u, v, grit) => {
    const x = u + 0.029 * noise(u, v, 4) + 0.008 * noise(u, v, 15);
    const fold =
      noise(x * 5, v, 6) +
      0.56 * noise(x * 6, v, 12) +
      0.3 * noise(x * 3, v, 25);
    const crack = Math.max(0, 1 - Math.abs(fold + 0.44) * 5);
    return 142 + fold * 61 - crack * 76 + grit * 25;
  }),
);

// Overlapping, differently lit leaf blades form a dense interior. Modelled
// sprays carry the silhouette and parallax.
const crown = new Uint8ClampedArray(cellSize * cellSize).fill(37);
for (let i = 0; i < 970; i++) {
  const cx = cellSize * (0.5 + 0.5 * hash(i, 0, 47));
  const cy = cellSize * (0.5 + 0.5 * hash(i, 1, 47));
  const angle = Math.PI * hash(i, 2, 47);
  const radius = 5.2 + 2.1 * hash(i, 3, 47);
  const value = 132 + 56 * hash(i, 4, 47);
  const c = Math.cos(angle),
    s = Math.sin(angle);
  for (let j = -10; j <= 10; j++)
    for (let k = -10; k <= 10; k++) {
      const along = (c * j + s * k) / radius;
      const width = (s * j - c * k) / radius;
      const side = Math.abs(width) * 1.9 + along * along;
      if (side > 1) continue;
      const x = (Math.floor(cx) + j + cellSize) % cellSize,
        y = (Math.floor(cy) + k + cellSize) % cellSize;
      crown[((y + 2) % cellSize) * cellSize + ((x + 1) % cellSize)] *= 0.62;
      crown[y * cellSize + x] =
        value + 37 * width + (width > 0 ? 17 : -15) - 23 * side;
    }
}
put(59, crown);

put(
  60,
  swatch((u, v, grit) => {
    const undulation = noise(u, v, 3) * 0.054 + noise(u, v, 9) * 0.006;
    const x = fract(u + 0.23) - 0.5,
      y = fract(v - 0.16) - 0.5;
    const knot = 1 / (1 + 210 * x * x + 65 * y * y);
    const t = v + undulation + 0.42 * y * knot;
    const bands = Math.sin(t * 38 * Math.PI + 0.76 * noise(u, t, 8));
    const rays = noise(u, t * 9, 9);
    return (
      136 +
      29 * bands +
      39 * rays +
      17 * grit -
      82 * knot +
      noise(u, t * 3, 4) * 28
    );
  }),
);

// Zinc and grit use the existing paint and mineral swatches.
const swatches = await sharp(texture('neuk-surfaces-v1.png'))
  .resize(cellSize, cellSize)
  .raw()
  .toBuffer();
for (let channel = 1; channel < 3; channel++) {
  const pixels = Buffer.alloc(cellSize * cellSize);
  for (let i = 0; i < pixels.length; i++) pixels[i] = swatches[3 * i + channel];
  put(60 + channel, pixels);
}

// Fine orange peel in the powder coat and faint rain tracks along panels.
put(
  63,
  swatch(
    (u, v, grit) =>
      128 + 54 * grit + 28 * noise(u * 4, v, 21) + 27 * noise(u * 8, v, 5),
  ),
);

await sharp(atlas, {
  raw: { width: atlasSize, height: atlasSize, channels: 1 },
})
  .toColourspace('b-w')
  .png({ compressionLevel: 9 })
  .toFile(texture(parkingSurfaceMapFilename));
