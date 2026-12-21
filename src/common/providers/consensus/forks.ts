import { setHasher } from '@chainsafe/persistent-merkle-tree';
import { hasher } from '@chainsafe/persistent-merkle-tree/hasher/hashtree';
import { ForkName } from '@lodestar/params';
import { ssz, sszTypesFor } from '@lodestar/types';

// ssz hashes through this package's global hasher; the default noble one is ~5x slower on a full state.
setHasher(hasher);

export const SUPPORTED_FORKS = [
  ForkName.capella,
  ForkName.deneb,
  ForkName.electra,
  ForkName.fulu,
  ForkName.gloas,
] as const;

export type SupportedForkKey = (typeof SUPPORTED_FORKS)[number];
type ForkSsz = ReturnType<typeof sszTypesFor<SupportedForkKey>>;
export type StateFields = (typeof ssz)[SupportedForkKey]['BeaconState']['fields'];

export type BytesRange = { start: number; end: number };
type StateFieldRanges = Record<keyof StateFields, BytesRange>;
export type SupportedBlock = ReturnType<ForkSsz['BeaconBlock']['fromJson']>;
export type SupportedStateView = ReturnType<ForkSsz['BeaconState']['toView']>;
export type SupportedWithdrawal = ReturnType<ForkSsz['Withdrawal']['fromJson']>;
export type SupportedWithdrawalsView = ReturnType<ForkSsz['Withdrawals']['toView']>;
export type SupportedValidatorView = ReturnType<ForkSsz['Validator']['toView']>;
export type SupportedBlockRootsView = SupportedStateView['blockRoots'];
type GloasSsz = ReturnType<typeof sszTypesFor<ForkName.gloas>>;
type GloasBlock = ReturnType<GloasSsz['BeaconBlock']['fromJson']>;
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

// `head` holds at least the fixed part of a state body that is `length` bytes long
export function getStateFieldRanges(forkName: SupportedForkKey, head: Uint8Array, length: number): StateFieldRanges {
  const stateType = ssz[forkName].BeaconState;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const ranges = stateType.getFieldRanges(view, 0, length);
  return Object.fromEntries(
    stateType.fieldsEntries.map(({ fieldName }, i) => [fieldName, ranges[i]]),
  ) as StateFieldRanges;
}

// A field of fixed size has the same range in every state of a fork
export function getFixedStateFieldRange(forkName: SupportedForkKey, fieldName: keyof StateFields): BytesRange {
  const stateType = ssz[forkName].BeaconState;
  if (stateType.fields[fieldName].fixedSize === null) {
    throw new Error(`State field [${fieldName}] has no fixed range`);
  }
  const empty = stateType.defaultView().serialize();
  return getStateFieldRanges(forkName, empty, empty.length)[fieldName];
}

export function isGloasBlock(block: SupportedBlock): block is GloasBlock {
  return 'signedExecutionPayloadBid' in block.body;
}

export function isGloasStateView(stateView: SupportedStateView): stateView is GloasStateView {
  return stateView.type === ssz.gloas.BeaconState;
}
