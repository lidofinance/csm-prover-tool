import { BLOCK_SIZE, digestNLevel, hashInto } from '@chainsafe/persistent-merkle-tree';
import { ByteVectorType, type ByteViews, type ContainerType } from '@chainsafe/ssz';

import { BYTES_PER_CHUNK } from './partial-list.js';

const CONTAINERS_PER_HASH_BATCH = 256;
const WORD_BYTES = Uint32Array.BYTES_PER_ELEMENT;

export function toByteViews(bytes: Uint8Array): ByteViews {
  return { uint8Array: bytes, dataView: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

// One hasher call per tree level for a batch of containers: a call per container takes four times longer on a full state
export function containerRootsFromBytes(elementType: ContainerType<any>, data: ByteViews): Uint8Array {
  const count = data.uint8Array.length / elementType.maxSize;
  const roots = new Uint8Array(count * BYTES_PER_CHUNK);
  const ranges = elementType.getFieldRanges(data.dataView, 0, elementType.maxSize);
  const fields = elementType.fieldsEntries.map(({ fieldType }, chunk) => {
    const { start: offset, end } = ranges[chunk];
    const size = end - offset;
    // Only such a field's root is its serialized bytes padded with zeros, or the hash of them as one block
    const fromBytes = (fieldType.isBasic || fieldType instanceof ByteVectorType) && size <= BLOCK_SIZE;
    return { offset, size, chunk, fromBytes };
  });
  if (!fields.every(({ fromBytes }) => fromBytes)) {
    // Any other field falls back to the library's own loop, so a new kind of fixed-size field costs time, not a code change
    for (let i = 0; i < count; i++) {
      const value = elementType.value_deserializeFromBytes(
        data,
        i * elementType.maxSize,
        (i + 1) * elementType.maxSize,
      );
      elementType.hashTreeRootInto(value, roots, i * BYTES_PER_CHUNK);
    }
    return roots;
  }
  const rowSize = 2 ** elementType.depth * BYTES_PER_CHUNK;
  const rows = toByteViews(new Uint8Array(CONTAINERS_PER_HASH_BATCH * rowSize));
  const blocks = toByteViews(new Uint8Array(CONTAINERS_PER_HASH_BATCH * BLOCK_SIZE));
  for (let from = 0; from < count; from += CONTAINERS_PER_HASH_BATCH) {
    const batch = Math.min(CONTAINERS_PER_HASH_BATCH, count - from);
    // The hasher works in place, so a buffer still holds the hashes of its previous use
    rows.uint8Array.fill(0, 0, batch * rowSize);
    for (const { offset, size, chunk } of fields) {
      const inRow = chunk * BYTES_PER_CHUNK;
      if (size <= BYTES_PER_CHUNK) {
        for (let i = 0; i < batch; i++) {
          copyBytes(data, (from + i) * elementType.maxSize + offset, rows, i * rowSize + inRow, size);
        }
        continue;
      }
      blocks.uint8Array.fill(0, 0, batch * BLOCK_SIZE);
      for (let i = 0; i < batch; i++) {
        copyBytes(data, (from + i) * elementType.maxSize + offset, blocks, i * BLOCK_SIZE, size);
      }
      const blockRoots = blocks.uint8Array.subarray(0, batch * BYTES_PER_CHUNK);
      hashInto(blocks.uint8Array.subarray(0, batch * BLOCK_SIZE), blockRoots);
      for (let i = 0; i < batch; i++) {
        copyBytes(blocks, i * BYTES_PER_CHUNK, rows, i * rowSize + inRow, BYTES_PER_CHUNK);
      }
    }
    roots.set(digestNLevel(rows.uint8Array.subarray(0, batch * rowSize), elementType.depth), from * BYTES_PER_CHUNK);
  }
  return roots;
}

// Four bytes at a time: byte by byte takes a quarter longer over a full state
function copyBytes(source: ByteViews, from: number, target: ByteViews, to: number, size: number): void {
  const inWords = size - (size % WORD_BYTES);
  for (let i = 0; i < inWords; i += WORD_BYTES) target.dataView.setUint32(to + i, source.dataView.getUint32(from + i));
  for (let i = inWords; i < size; i++) target.uint8Array[to + i] = source.uint8Array[from + i];
}
