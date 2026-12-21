import { LeafNode, ProofType, createProof } from '@chainsafe/persistent-merkle-tree';
import { ssz } from '@lodestar/types';

import { BYTES_PER_CHUNK, partialListNode } from '../src/common/helpers/partial-list.js';

// Lengths around the points where a list gets its next chunk or its next progressive subtree
const LENGTHS = [0, 1, 2, 4, 5, 6, 20, 21, 22, 84, 85, 86];

const validator = (i: number) => ({ ...ssz.phase0.Validator.defaultValue(), effectiveBalance: i + 1 });

const lists = {
  'a list of containers': { type: ssz.fulu.BeaconState.fields.validators, value: validator },
  'a progressive list of containers': { type: ssz.gloas.BeaconState.fields.validators, value: validator },
  'a list of numbers': { type: ssz.fulu.BeaconState.fields.balances, value: (i: number) => i + 1 },
  'a progressive list of numbers': { type: ssz.gloas.BeaconState.fields.balances, value: (i: number) => i + 1 },
};

describe.each(Object.entries(lists))('partialListNode of %s', (_, { type, value }) => {
  const listType = type as any;
  const { elementType } = listType;
  const itemsPerChunk: number = listType.itemsPerChunk ?? 1;

  it.each(LENGTHS)('gives the root and the proofs of the whole list with %i elements', (length) => {
    const values = Array.from({ length }, (_, i) => value(i));
    const wholeNode = listType.toView(values).node;
    const chunks = elementType.isBasic
      ? new Uint8Array(Math.ceil(length / itemsPerChunk) * BYTES_PER_CHUNK)
      : Buffer.concat(values.map((v) => elementType.hashTreeRoot(v)));
    if (elementType.isBasic) chunks.set(listType.serialize(values));
    const leaf = (i: number) =>
      elementType.isBasic
        ? LeafNode.fromRoot(chunks.subarray(i * BYTES_PER_CHUNK, (i + 1) * BYTES_PER_CHUNK))
        : elementType.toView(values[i]).node;
    const all = Array.from({ length }, (_, i) => i);
    const some = all.filter((i) => [0, Math.floor(length / 2), length - 1].includes(i));
    for (const kept of [[], some, all]) {
      const requested = kept.map((i) => Math.floor(i / itemsPerChunk));
      const node = partialListNode(listType, chunks, length, requested, leaf);
      expect(node.root).toEqual(listType.hashTreeRoot(values));
      for (const i of kept) {
        const { gindex } = listType.getPathInfo([i]);
        expect(createProof(node, { type: ProofType.single, gindex })).toEqual(
          createProof(wholeNode, { type: ProofType.single, gindex }),
        );
      }
    }
  });
});
