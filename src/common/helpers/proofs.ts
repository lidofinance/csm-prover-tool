import { createHash } from 'node:crypto';

import { ProofType, type SingleProof, Tree, concatGindices, createProof } from '@chainsafe/persistent-merkle-tree';
import type { CompositeTypeAny, ValueOf } from '@chainsafe/ssz';
import { type RootHex, ssz } from '@lodestar/types';
import type { Hex } from 'viem';

import type { BeaconBlockHeaderStruct, ValidatorStruct, WithdrawalStruct } from '../contracts/structs.js';
import { epochToBigInt } from '../providers/consensus/epoch.js';
import type {
  SupportedBlockRootsView,
  SupportedBlockView,
  SupportedStateView,
  SupportedValidatorView,
  SupportedWithdrawal,
} from '../providers/consensus/forks.js';
import type { BlockHeaderResponse } from '../providers/consensus/response.interface.js';

// Field names are taken from the properties the selector reads, so the compiler checks them
function gindexOf<T extends CompositeTypeAny>(type: T, select: (value: ValueOf<T>) => unknown): bigint {
  const path: (string | number)[] = [];
  const recorder: unknown = new Proxy(
    {},
    {
      get: (_, prop) => {
        path.push(Number.isNaN(Number(prop)) ? String(prop) : Number(prop));
        return recorder;
      },
    },
  );
  select(recorder as ValueOf<T>);
  return type.getPathInfo(path).gindex;
}

export async function generateValidatorProof(stateView: SupportedStateView, valIndex: number): Promise<SingleProof> {
  const gI = gindexOf(stateView.type, (state) => state.validators[valIndex]);
  return createProof(stateView.node, { type: ProofType.single, gindex: gI }) as SingleProof;
}

export async function generateWithdrawalProof(
  stateView: SupportedStateView,
  blockView: SupportedBlockView,
  withdrawalOffset: number,
): Promise<SingleProof> {
  if ('payloadExpectedWithdrawals' in stateView) {
    const gI = gindexOf(stateView.type, (state) => state.payloadExpectedWithdrawals[withdrawalOffset]);
    return createProof(stateView.node, { type: ProofType.single, gindex: gI }) as SingleProof;
  }

  // NOTE: ugly hack to replace root with the value to make a proof
  const patchedTree = new Tree(stateView.node);
  const stateWdGindex = gindexOf(stateView.type, (state) => state.latestExecutionPayloadHeader.withdrawalsRoot);
  if (!('executionPayload' in blockView.body)) throw new Error('Execution payload is missing before Gloas');
  const withdrawals = blockView.body.executionPayload.withdrawals;
  patchedTree.setNode(stateWdGindex, withdrawals.node);
  const withdrawalGI = withdrawals.type.getPropertyGindex(withdrawalOffset) as bigint;
  const gI = concatGindices([stateWdGindex, withdrawalGI]);
  return createProof(patchedTree.rootNode, {
    type: ProofType.single,
    gindex: gI,
  }) as SingleProof;
}

export async function generateBlockRootsProof(
  recentStateView: SupportedStateView,
  withdrawalSlot: number,
): Promise<SingleProof> {
  // A field getter on the full view would keep the whole state alive until the macrotask ends
  const rootIndex = withdrawalSlot % recentStateView.type.fields.blockRoots.length;
  const gI = gindexOf(recentStateView.type, (state) => state.blockRoots[rootIndex]);
  return createProof(recentStateView.node, { type: ProofType.single, gindex: gI }) as SingleProof;
}

export function getWithdrawalView(
  stateView: SupportedStateView,
  blockView: SupportedBlockView,
  withdrawalOffset: number,
) {
  if ('payloadExpectedWithdrawals' in stateView) {
    return stateView.payloadExpectedWithdrawals.get(withdrawalOffset);
  }
  if (!('executionPayload' in blockView.body)) throw new Error('Execution payload is missing before Gloas');
  return blockView.body.executionPayload.withdrawals.get(withdrawalOffset);
}

export function beaconHeaderRoot(header: BlockHeaderResponse): Uint8Array {
  return ssz.phase0.BeaconBlockHeader.hashTreeRoot(header.header.message);
}

export async function generateBalanceProof(
  stateView: SupportedStateView,
  validatorIndex: number,
): Promise<SingleProof> {
  const gI = gindexOf(stateView.type, (state) => state.balances[validatorIndex]);
  return createProof(stateView.node, { type: ProofType.single, gindex: gI }) as SingleProof;
}

export async function generateHistoricalStateProof(
  finalizedStateView: SupportedStateView,
  summaryBlockRoots: SupportedBlockRootsView,
  summaryIndex: number,
  rootIndex: number,
): Promise<SingleProof> {
  // NOTE: ugly hack to replace root with the value to make a proof
  const patchedTree = new Tree(finalizedStateView.node);
  const blockSummaryRootGI = gindexOf(
    finalizedStateView.type,
    (state) => state.historicalSummaries[summaryIndex].blockSummaryRoot,
  );
  patchedTree.setNode(blockSummaryRootGI, summaryBlockRoots.node);
  const blockRootsGI = summaryBlockRoots.type.getPropertyGindex(rootIndex) as bigint;
  const gI = concatGindices([blockSummaryRootGI, blockRootsGI]);
  return createProof(patchedTree.rootNode, {
    type: ProofType.single,
    gindex: gI,
  }) as SingleProof;
}

// port of https://github.com/ethereum/go-ethereum/blob/master/beacon/merkle/merkle.go
export function verifyProof(root: Uint8Array, gI: bigint, proof: Uint8Array[], value: Uint8Array) {
  let buf = value;

  proof.forEach((p) => {
    const hasher = createHash('sha256');
    if (gI % 2n == 0n) {
      hasher.update(buf);
      hasher.update(p);
    } else {
      hasher.update(p);
      hasher.update(buf);
    }
    buf = hasher.digest();
    gI >>= 1n;
    if (gI == 0n) {
      throw new Error('Branch has extra item');
    }
  });

  if (gI != 1n) {
    throw new Error('Branch is missing items');
  }

  if (toHex(root) != toHex(buf)) {
    throw new Error('Proof is not valid');
  }
}

export function toHex(value: Uint8Array): Hex {
  return `0x${Buffer.from(value).toString('hex')}`;
}

export function toRootHex(value: RootHex | Uint8Array): RootHex {
  return typeof value === 'string' ? value : toHex(value);
}

export function toBeaconHeaderStruct(header: BlockHeaderResponse): BeaconBlockHeaderStruct {
  const message = header.header.message;
  return {
    slot: BigInt(message.slot),
    proposerIndex: BigInt(message.proposerIndex),
    parentRoot: toHex(message.parentRoot),
    stateRoot: toHex(message.stateRoot),
    bodyRoot: toHex(message.bodyRoot),
  };
}

export function toValidatorStruct(validator: SupportedValidatorView): ValidatorStruct {
  return {
    pubkey: toHex(validator.pubkey),
    withdrawalCredentials: toHex(validator.withdrawalCredentials),
    effectiveBalance: BigInt(validator.effectiveBalance),
    slashed: Boolean(validator.slashed),
    activationEligibilityEpoch: epochToBigInt(validator.activationEligibilityEpoch),
    activationEpoch: epochToBigInt(validator.activationEpoch),
    exitEpoch: epochToBigInt(validator.exitEpoch),
    withdrawableEpoch: epochToBigInt(validator.withdrawableEpoch),
  };
}

export function toWithdrawalStruct(withdrawal: SupportedWithdrawal): WithdrawalStruct {
  return {
    index: BigInt(withdrawal.index),
    validatorIndex: BigInt(withdrawal.validatorIndex),
    withdrawalAddress: toHex(withdrawal.address),
    amount: BigInt(withdrawal.amount),
  };
}
