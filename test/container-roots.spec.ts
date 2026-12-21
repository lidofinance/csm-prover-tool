import { ssz } from '@lodestar/types';

import { containerRootsFromBytes, toByteViews } from '../src/common/helpers/container-roots.js';

// Counts around the point where the containers get their next hash batch
const COUNTS = [0, 1, 2, 255, 256, 257, 600];

const bytes = (length: number, seed: number) => Uint8Array.from({ length }, (_, j) => (seed * 31 + j * 17 + 7) % 256);

const containers = {
  validators: {
    type: ssz.phase0.Validator,
    value: (i: number) => ({
      pubkey: bytes(48, i),
      withdrawalCredentials: bytes(32, i + 1),
      effectiveBalance: 2 ** 40 + i,
      slashed: i % 2 === 1,
      activationEligibilityEpoch: 2 ** 32 + i,
      activationEpoch: i,
      exitEpoch: i % 3 === 0 ? Infinity : 2 ** 45 + i,
      withdrawableEpoch: Infinity,
    }),
  },
  'block headers': {
    type: ssz.phase0.BeaconBlockHeader,
    value: (i: number) => ({
      slot: 2 ** 33 + i,
      proposerIndex: i,
      parentRoot: bytes(32, i),
      stateRoot: bytes(32, i + 1),
      bodyRoot: bytes(32, i + 2),
    }),
  },
  'containers with a field that is not hashed from its serialized bytes': {
    type: ssz.phase0.AttestationData,
    value: (i: number) => ({
      slot: 2 ** 33 + i,
      index: i,
      beaconBlockRoot: bytes(32, i),
      source: { epoch: i, root: bytes(32, i + 1) },
      target: { epoch: i + 1, root: bytes(32, i + 2) },
    }),
  },
  'containers with a field longer than one hash block': {
    type: ssz.phase0.DepositData,
    value: (i: number) => ({
      pubkey: bytes(48, i),
      withdrawalCredentials: bytes(32, i + 1),
      amount: 2 ** 40 + i,
      signature: bytes(96, i + 2),
    }),
  },
};

describe.each(Object.entries(containers))('containerRootsFromBytes of %s', (_, { type, value }) => {
  const containerType = type as any;

  it.each(COUNTS)('gives the roots the library gives for %i containers', (count) => {
    const values = Array.from({ length: count }, (_, i) => value(i));
    const data = toByteViews(Buffer.concat(values.map((v) => containerType.serialize(v))));
    const roots = Buffer.concat(values.map((v) => containerType.hashTreeRoot(v)));
    expect(Buffer.compare(containerRootsFromBytes(containerType, data), roots)).toBe(0);
  });
});
