import {
  decompressEdinburghTile,
  type TileTask,
  type TileReply,
} from './edinburgh-packed-tile';

// One job at a time bounds temporary allocations on phones. Queue compressed
// blobs, skipping any tiles outside the new viewport before decompressing them.
export class EdinburghMeshDecoder {
  private worker?: Worker | null;
  private queue = Promise.resolve();
  private cancel?: () => void;

  decode(task: TileTask, signal: AbortSignal) {
    const next = this.queue.then(() => this.run(task, signal));
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async run(task: TileTask, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.worker === undefined) {
      try {
        this.worker = new Worker(
          new URL('./edinburgh-mesh.worker.ts', import.meta.url),
          { type: 'module' },
        );
      } catch {
        this.worker = null;
      }
    }
    const worker = this.worker;
    if (!worker) return decompressEdinburghTile(task);
    const reply = await new Promise<TileReply | null>((resolve, reject) => {
      this.cancel = () => reject(new DOMException('Map removed', 'AbortError'));
      worker.onmessage = ({ data }: MessageEvent<TileReply>) => resolve(data);
      worker.onerror = (event) => {
        // An uncached chunk or unsupported worker must never hide buildings.
        event.preventDefault();
        resolve(null);
      };
      worker.onmessageerror = () => resolve(null);
      try {
        worker.postMessage(task);
      } catch {
        resolve(null);
      }
    });
    this.cancel = undefined;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    if (!reply) {
      worker.terminate();
      this.worker = null;
      signal.throwIfAborted();
      return decompressEdinburghTile(task);
    }
    if ('error' in reply) throw new Error(reply.error);
    return reply;
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
    this.cancel?.();
    this.cancel = undefined;
  }
}
