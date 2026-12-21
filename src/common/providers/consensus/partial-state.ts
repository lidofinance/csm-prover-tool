import { LeafNode, type Node, Tree } from '@chainsafe/persistent-merkle-tree';
import { byteArrayEquals, toHexString } from '@chainsafe/ssz';
import { ssz } from '@lodestar/types';

import type { State } from './consensus.js';
import type { StateFields, SupportedStateView } from './forks.js';
// The module that sets the native hasher: the tree below is hashed through the global one
import './forks.js';
import { containerRootsFromBytes, toByteViews } from '../../helpers/container-roots.js';
import { BYTES_PER_CHUNK, partialListNode } from '../../helpers/partial-list.js';

type PerValidatorBasicField =
  'balances' | 'inactivityScores' | 'previousEpochParticipation' | 'currentEpochParticipation';

// Lists with an element per validator are most of the state's tree, so only the requested elements are built
const PARTIAL_LISTS: Record<string, (listType: any, bytes: Uint8Array, validatorIndices: number[]) => Node> = {
  validators: partialValidatorsNode,
  balances: partialBasicListNode,
  inactivityScores: partialBasicListNode,
  previousEpochParticipation: partialBasicListNode,
  currentEpochParticipation: partialBasicListNode,
} satisfies Partial<Record<keyof StateFields, unknown>>;

export function deserializePartialStateView(
  state: State,
  stateRoot: Uint8Array,
  validatorIndices: number[],
): SupportedStateView {
  const stateType = ssz[state.forkName].BeaconState;
  const data = toByteViews(state.bodyBytes);
  const ranges = stateType.getFieldRanges(data.dataView, 0, state.bodyBytes.length);
  const tree = new Tree(stateType.defaultView().node);
  stateType.fieldsEntries.forEach(({ fieldName, fieldType, gindex }, i) => {
    const { start, end } = ranges[i];
    const partial = PARTIAL_LISTS[fieldName];
    const node = partial
      ? partial(fieldType, state.bodyBytes.subarray(start, end), validatorIndices)
      : fieldType.tree_deserializeFromBytes(data, start, end);
    tree.setNode(gindex, node);
  });
  const stateView = stateType.getView(tree);
  const root = stateView.hashTreeRoot();
  if (!byteArrayEquals(root, stateRoot)) {
    throw new Error(
      `State root mismatch: expected ${toHexString(stateRoot)}, the state body gives ${toHexString(root)}`,
    );
  }
  return stateView;
}

function partialValidatorsNode(
  validatorsType: StateFields['validators'],
  bytes: Uint8Array,
  validatorIndices: number[],
): Node {
  const { elementType } = validatorsType;
  const data = toByteViews(bytes);
  const count = bytes.length / elementType.maxSize;
  const roots = containerRootsFromBytes(elementType, data);
  return partialListNode(validatorsType, roots, count, validatorIndices, (i) =>
    elementType.tree_deserializeFromBytes(data, i * elementType.maxSize, (i + 1) * elementType.maxSize),
  );
}

function partialBasicListNode(
  listType: StateFields[PerValidatorBasicField],
  bytes: Uint8Array,
  validatorIndices: number[],
): Node {
  // A copy, so that the last chunk is zero-padded to its 32 bytes
  const chunks = new Uint8Array(Math.ceil(bytes.length / BYTES_PER_CHUNK) * BYTES_PER_CHUNK);
  chunks.set(bytes);
  const requested = validatorIndices.map((i) => Math.floor(i / listType.itemsPerChunk));
  const length = bytes.length / listType.elementType.byteLength;
  return partialListNode(listType, chunks, length, requested, (i) =>
    LeafNode.fromRoot(chunks.subarray(i * BYTES_PER_CHUNK, (i + 1) * BYTES_PER_CHUNK)),
  );
}
