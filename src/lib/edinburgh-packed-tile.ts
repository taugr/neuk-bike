import { groupBuildingTriangles } from './edinburgh-mesh-batches';
import type { EdinburghMesh, EdinburghTransform } from './edinburgh-mesh';
import { prepareCityWalls } from './edinburgh-wall-runs';

export const signature = 0x3455454e;
export const bytePlaneSignature = 0x4255454e;
export const headerBytes = 36;
export const compactIndexCapacity = 65536;

export type PackedLayout = {
  transform: EdinburghTransform;
  strides: number[];
  byteOffset: number;
  calibrate: boolean;
};

export function unpackEdinburghTile(bytes: ArrayBuffer, layout: PackedLayout) {
  const { strides, byteOffset, transform, calibrate } = layout;
  if (byteOffset && bytes.byteLength <= byteOffset)
    throw new Error('Invalid Edinburgh overview mesh');
  const length = bytes.byteLength - byteOffset;
  if (length < headerBytes || length % 2)
    throw new Error('Invalid Edinburgh mesh length');
  const header = new DataView(bytes, byteOffset, headerBytes);
  const format = header.getUint32(0, true);
  if (format !== signature && format !== bytePlaneSignature)
    throw new Error('Unknown Edinburgh mesh format');
  const sizes = strides.map((stride, index) => {
    const vertices = header.getUint32(12 + index * 8, true);
    return {
      vertices,
      indices: header.getUint32(16 + index * 8, true),
      wide: vertices / stride > compactIndexCapacity,
    };
  });
  if (
    headerBytes +
      2 *
        sizes.reduce(
          (sum, { vertices, indices, wide }) =>
            sum + vertices + indices * (wide ? 2 : 1),
          0,
        ) !==
      length ||
    strides.some(
      (stride, i) => sizes[i].vertices % stride || sizes[i].indices % 3,
    )
  )
    throw new Error('Invalid Edinburgh mesh sections');
  const data = new Uint16Array(bytes, byteOffset + headerBytes);
  const planes = new Uint8Array(bytes, byteOffset + headerBytes);
  let cursor = 0;
  const readWord =
    format === bytePlaneSignature
      ? () => (planes[cursor + data.length] << 8) | planes[cursor++]
      : () => data[cursor++];
  const readDelta = (wide = false) => {
    let value = readWord();
    if (wide) value |= readWord() << 16;
    return (value >>> 1) ^ -(value & 1);
  };
  // The last section in v4 contains decorative roof strokes. The city now
  // shades its eaves directly. Validate the section length but skip that data.
  const [roofs, walls] = sizes
    .slice(0, 2)
    .map(({ vertices, indices: count, wide }, index) => {
      const stride = strides[index];
      // Retain the source precision in both caches. The vertex shader expands
      // these values, avoiding a second, twice-as-large copy on the GPU.
      const packed = new Int16Array(vertices);
      for (let component = 0; component < stride; component++) {
        let previous = 0;
        for (let i = component; i < vertices; i += stride) {
          previous = ((previous + readDelta()) << 16) >> 16;
          packed[i] = previous;
        }
      }
      const indices = wide ? new Uint32Array(count) : new Uint16Array(count);
      let previous = 0;
      for (let i = 0; i < count; i++) {
        previous += readDelta(wide);
        if (!wide) previous &= 65535;
        const from = previous * stride;
        if (from < 0 || from >= vertices)
          throw new Error('Invalid Edinburgh mesh index');
        indices[i] = previous;
      }
      return { vertices: packed, indices, batches: [] };
    });
  const mesh: EdinburghMesh = {
    roofs,
    walls,
    transform,
    buildings: header.getUint32(4, true),
    surveyed: header.getUint32(8, true),
  };

  const childCount = byteOffset / 8;
  // Keep the small lookup tables without retaining the decompressed mesh.
  const ends = new Uint32Array(bytes, 0, childCount * 2).slice();
  const roofEnds = ends.subarray(0, childCount);
  const wallEnds = ends.subarray(childCount);
  const valid = (offsets: Uint32Array, count: number) =>
    offsets.at(-1) === count &&
    offsets.every((end, i) => end % 3 === 0 && (!i || end >= offsets[i - 1]));
  if (
    byteOffset &&
    (!valid(roofEnds, mesh.roofs.indices.length) ||
      !valid(wallEnds, mesh.walls.indices.length))
  )
    throw new Error('Invalid Edinburgh overview tile ranges');
  if (!calibrate)
    for (const [section, stride, ends] of [
      [mesh.roofs, strides[0], roofEnds],
      [mesh.walls, strides[1], wallEnds],
    ] as const) {
      if (!byteOffset && section === mesh.walls)
        section.indices = prepareCityWalls(
          section.vertices,
          section.indices,
          stride,
        );
      section.batches = groupBuildingTriangles(
        section.vertices,
        section.indices,
        stride,
        mesh.transform,
        byteOffset ? ends : undefined,
      );
    }

  return { mesh, roofEnds, wallEnds };
}

export type UnpackedTile = ReturnType<typeof unpackEdinburghTile>;

export function tileTransferBuffers({
  mesh: { roofs, walls },
  roofEnds,
}: UnpackedTile) {
  return [
    roofs.vertices.buffer,
    roofs.indices.buffer,
    walls.vertices.buffer,
    walls.indices.buffer,
    roofEnds.buffer, // shared by both child lookup tables
  ];
}

export type TileTask = { compressed: Blob; layout: PackedLayout };
export type TileReply = UnpackedTile | { error: string };

export async function decompressEdinburghTile({
  compressed,
  layout,
}: TileTask) {
  const stream = compressed
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  const bytes = await new Response(stream).arrayBuffer();
  return unpackEdinburghTile(bytes, layout);
}
