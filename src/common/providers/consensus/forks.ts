import { LeafNode, type Node, Tree, setHasher, subtreeFillToContents } from '@chainsafe/persistent-merkle-tree';
import { hasher } from '@chainsafe/persistent-merkle-tree/hasher/hashtree';
import { type ByteViews, ProgressiveListCompositeType, progressiveSubtreeFillToContents } from '@chainsafe/ssz';
import { ForkName } from '@lodestar/params';
import { ssz, sszTypesFor } from '@lodestar/types';

import type { State } from './consensus.js';

// ssz hashes through this package's global hasher; the default noble one is ~5x slower on a full state.
setHasher(hasher);

const SUPPORTED_FORKS = [ForkName.capella, ForkName.deneb, ForkName.electra, ForkName.fulu, ForkName.gloas] as const;

export type SupportedForkKey = (typeof SUPPORTED_FORKS)[number];
type ForkSsz = ReturnType<typeof sszTypesFor<SupportedForkKey>>;
type StateFields = (typeof ssz)[SupportedForkKey]['BeaconState']['fields'];

export type SupportedBlock = ReturnType<ForkSsz['BeaconBlock']['fromJson']>;
export type SupportedBlockView = ReturnType<ForkSsz['BeaconBlock']['toView']>;
export type SupportedStateView = ReturnType<ForkSsz['BeaconState']['toView']>;
export type SupportedWithdrawal = ReturnType<ForkSsz['Withdrawal']['fromJson']>;
export type SupportedValidatorView = ReturnType<ForkSsz['Validator']['toView']>;
export type SupportedBlockRootsView = SupportedStateView['blockRoots'];
type GloasSsz = ReturnType<typeof sszTypesFor<ForkName.gloas>>;
type GloasBlock = ReturnType<GloasSsz['BeaconBlock']['fromJson']>;
type GloasBlockView = ReturnType<GloasSsz['BeaconBlock']['toView']>;
type GloasStateView = ReturnType<GloasSsz['BeaconState']['toView']>;

export function parseFork(forkName: string): SupportedForkKey {
  if (!(SUPPORTED_FORKS as readonly string[]).includes(forkName)) {
    throw new Error(`Fork name [${forkName}] is not supported`);
  }
  return forkName as SupportedForkKey;
}

export function getSsz(forkName: SupportedForkKey): ForkSsz {
  return sszTypesFor(forkName);
}

export function getStateFieldsBytes(state: State): Record<keyof StateFields, Uint8Array> {
  const { bodyBytes, forkName } = state;
  const stateType = ssz[forkName].BeaconState;
  const view = new DataView(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength);
  const ranges = stateType.getFieldRanges(view, 0, bodyBytes.byteLength);
  return Object.fromEntries(
    stateType.fieldsEntries.map(({ fieldName }, i) => [fieldName, bodyBytes.subarray(ranges[i].start, ranges[i].end)]),
  ) as Record<keyof StateFields, Uint8Array>;
}

export function deserializePartialStateView(state: State, validatorIndices: number[]): SupportedStateView {
  const stateType = ssz[state.forkName].BeaconState;
  const { validators, ...otherFields } = getStateFieldsBytes(state);
  const tree = new Tree(stateType.defaultView().node);
  for (const [fieldName, bytes] of Object.entries(otherFields)) {
    const { gindex, type } = stateType.getPathInfo([fieldName]);
    tree.setNode(gindex, type.tree_deserializeFromBytes(toByteViews(bytes), 0, bytes.length));
  }
  const stateView = stateType.getView(tree);
  stateView.validators = deserializePartialValidatorsView(stateType.fields.validators, validators, validatorIndices);
  return stateView;
}

function toByteViews(bytes: Uint8Array): ByteViews {
  return { uint8Array: bytes, dataView: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

// Validators the worker does not touch are kept as their roots only
function deserializePartialValidatorsView(
  validatorsType: StateFields['validators'],
  bytes: Uint8Array,
  validatorIndices: number[],
): SupportedStateView['validators'] {
  const { elementType } = validatorsType;
  const data = toByteViews(bytes);
  const requested = new Set(validatorIndices);
  const nodes: Node[] = [];
  for (let start = 0; start < bytes.length; start += elementType.maxSize) {
    const node = elementType.tree_deserializeFromBytes(data, start, start + elementType.maxSize);
    nodes.push(requested.has(nodes.length) ? node : LeafNode.fromRoot(node.root));
  }
  const chunksNode =
    validatorsType instanceof ProgressiveListCompositeType
      ? progressiveSubtreeFillToContents(nodes)
      : subtreeFillToContents(nodes, validatorsType.chunkDepth);
  const node = validatorsType.tree_setChunksNode(validatorsType.defaultView().node, chunksNode, nodes.length);
  return validatorsType.getView(new Tree(node));
}

export function isGloasBlock(block: SupportedBlock): block is GloasBlock {
  return 'signedExecutionPayloadBid' in block.body;
}

export function isGloasBlockView(blockView: SupportedBlockView): blockView is GloasBlockView {
  return blockView.type === ssz.gloas.BeaconBlock;
}

export function isGloasStateView(stateView: SupportedStateView): stateView is GloasStateView {
  return stateView.type === ssz.gloas.BeaconState;
}
