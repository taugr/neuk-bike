import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { EdinburghMeshDecoder } from './edinburgh-mesh-decoder';
import { edinburghMeshLayout, finishEdinburghTile } from './edinburgh-mesh';
import {
  decompressEdinburghTile,
  tileTransferBuffers,
  type TileReply,
  type TileTask,
} from './edinburgh-packed-tile';

const tile: TileTask = {
  compressed: new Blob([
    new Uint8Array(
      readFileSync('public/data/edinburgh-buildings/meshes/32187/20422.bin.gz'),
    ),
  ]),
  layout: edinburghMeshLayout(32187, 20422, 16),
};
afterEach(() => vi.unstubAllGlobals());

it('can render a shipped tile when the worker script is unavailable', async () => {
  const failed = vi.fn();
  vi.stubGlobal(
    'Worker',
    class {
      onerror?: (event: Event) => void;
      terminate = failed;
      postMessage() {
        this.onerror?.(new Event('error'));
      }
    },
  );
  const decoder = new EdinburghMeshDecoder();
  const result = await decoder.decode(tile, new AbortController().signal);
  const { mesh } = finishEdinburghTile(result, tile.layout);
  expect(failed).toHaveBeenCalledOnce();
  expect(mesh.roofs.batches.length).toBeGreaterThan(0);
  expect(mesh.walls.batches.length).toBeGreaterThan(0);
  expect(mesh.walls.vertices).toBeInstanceOf(Int16Array);
  decoder.dispose();
});

it('skips superseded requests before allocating their geometry and terminates with the layer', async () => {
  const sent = vi.fn(),
    terminated = vi.fn();
  let complete: (tile: TileReply) => void;
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (message: { data: TileReply }) => void;
      terminate = terminated;
      postMessage(task: TileTask) {
        sent(task);
        complete = (data) => this.onmessage?.({ data });
      }
    },
  );
  const decoder = new EdinburghMeshDecoder();
  const stale = new AbortController();
  const first = decoder.decode(tile, new AbortController().signal);
  const second = decoder.decode(tile, stale.signal);
  stale.abort();
  await Promise.resolve();
  expect(sent).toHaveBeenCalledOnce();
  complete!({ error: 'Invalid Edinburgh mesh' });
  await expect(first).rejects.toThrow('Invalid Edinburgh mesh');
  await expect(second).rejects.toMatchObject({ name: 'AbortError' });
  expect(sent).toHaveBeenCalledOnce();
  const active = decoder.decode(tile, new AbortController().signal);
  await Promise.resolve();
  decoder.dispose();
  await expect(active).rejects.toMatchObject({ name: 'AbortError' });
  expect(terminated).toHaveBeenCalledOnce();
});

it('transfers packed buffers without cloning the uncompressed tile', async () => {
  const payload = await decompressEdinburghTile(tile);
  const { roofs } = payload.mesh;
  const copy = structuredClone(payload, {
    transfer: tileTransferBuffers(payload),
  });
  expect(roofs.vertices.byteLength).toBe(0);
  expect(copy.mesh.roofs.vertices.length).toBeGreaterThan(0);
  expect(copy.wallEnds.buffer).toBe(copy.roofEnds.buffer);
});
