// A data-only worker. MapLibre and the registered street photography stay
// on the map thread. Transfer the typed arrays directly to the render cache.
import {
  decompressEdinburghTile,
  tileTransferBuffers,
  type TileTask,
} from './edinburgh-packed-tile';

self.onmessage = async ({ data }: MessageEvent<TileTask>) => {
  try {
    const tile = await decompressEdinburghTile(data);
    self.postMessage(tile, { transfer: tileTransferBuffers(tile) });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : 'Invalid Edinburgh mesh',
    });
  }
};
