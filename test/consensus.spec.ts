import { type ServerResponse, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import { ssz } from '@lodestar/types';

import { Consensus } from '../src/common/providers/consensus/consensus.js';
import { DownloadProgress } from '../src/common/providers/consensus/download-progress.js';
import {
  SUPPORTED_FORKS,
  type SupportedForkKey,
  getFixedStateFieldRange,
} from '../src/common/providers/consensus/forks.js';

const VALIDATORS_COUNT = 3;

function buildState(forkName: SupportedForkKey) {
  const stateView = ssz[forkName].BeaconState.defaultViewDU();
  for (let i = 0; i < stateView.blockRoots.length; i++) {
    // No zero byte at the end of a root: a part that lost its last byte must differ
    const root = ssz.Root.defaultValue().fill(1);
    new DataView(root.buffer).setUint32(0, i);
    stateView.blockRoots.set(i, root);
  }
  for (let i = 0; i < VALIDATORS_COUNT; i++) {
    const validator = ssz.phase0.Validator.defaultValue();
    validator.pubkey.fill(i + 1);
    stateView.validators.push(ssz.phase0.Validator.toViewDU(validator));
  }
  return { body: stateView.serialize(), blockRoots: stateView.blockRoots.serialize() };
}

function consensusServing(
  forkName: SupportedForkKey,
  body: Uint8Array,
  chunkSize: number,
  declared?: number,
  progress?: object,
) {
  const config = { CL_API_URLS: ['http://cl'], CL_API_MAX_RETRIES: 0, CL_API_RETRY_DELAY_MS: 0 };
  const logger = { log: () => {}, warn: () => {} };
  const configService = { get: (key: keyof typeof config) => config[key] };
  const consensus = new Consensus(logger as any, undefined as any, progress as any, configService as any);
  (consensus as any).baseGet = async () => {
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < body.length; at += chunkSize) chunks.push(body.subarray(at, at + chunkSize));
    const headers: Record<string, string> = { 'eth-consensus-version': forkName };
    if (declared !== undefined) headers['content-length'] = String(declared);
    return { body: Readable.from(chunks, { objectMode: false }), headers };
  };
  return consensus;
}

describe.each(SUPPORTED_FORKS)('Consensus state download on %s', (forkName) => {
  const { fixedEnd } = ssz[forkName].BeaconState;
  const { body, blockRoots } = buildState(forkName);
  const blockRootsEnd = getFixedStateFieldRange(forkName, 'blockRoots').end;
  const chunkSizes = {
    'chunks that split every validator': ssz.phase0.Validator.maxSize - 1,
    'a chunk one byte short of the end of the block roots': blockRootsEnd - 1,
    'a chunk that ends with the block roots': blockRootsEnd,
    'a chunk one byte over the end of the block roots': blockRootsEnd + 1,
    'one chunk': body.length,
  };

  describe.each(Object.entries(chunkSizes))('in %s', (_, chunkSize) => {
    it.each([
      ['with', body.length],
      ['without', undefined],
    ])('gives the whole state and its parts %s content-length', async (_, declared) => {
      const consensus = consensusServing(forkName, body, chunkSize, declared);
      const state = await consensus.getState('finalized');
      expect(state.forkName).toBe(forkName);
      expect(Buffer.compare(state.bodyBytes, body)).toBe(0);
      expect(Buffer.compare((await consensus.getBlockRoots('finalized')).bytes, blockRoots)).toBe(0);
    });
  });

  it('loses no chunk next to the CLI progress listener', async () => {
    const consensus = consensusServing(forkName, body, fixedEnd, undefined, new DownloadProgress());
    expect(Buffer.compare((await consensus.getState('finalized')).bodyBytes, body)).toBe(0);
    expect(Buffer.compare((await consensus.getBlockRoots('finalized')).bytes, blockRoots)).toBe(0);
  });

  it('gives no fixed range for a field of variable size', () => {
    expect(() => getFixedStateFieldRange(forkName, 'validators')).toThrow(
      'State field [validators] has no fixed range',
    );
  });

  it('rejects a body cut short', async () => {
    const consensus = consensusServing(forkName, body.subarray(0, blockRootsEnd - 1), fixedEnd);
    await expect(consensus.getState('finalized')).rejects.toThrow('State body too small');
    await expect(consensus.getBlockRoots('finalized')).rejects.toThrow('State body too small');
  });
});

describe('Consensus state download that fails', () => {
  const forkName = SUPPORTED_FORKS[0];
  const { body } = buildState(forkName);
  let respond: (res: ServerResponse) => void;
  const server = createServer((_, res) => respond(res));
  beforeAll((done) => void server.listen(0, '127.0.0.1', done));
  afterAll((done) => {
    server.closeAllConnections();
    server.close(done);
  });

  // The client's own response body: it raises an uncaught error when destroyed unread with no error listener
  function consensusAskingTheServer(progress?: object) {
    const consensus = consensusServing(forkName, body, body.length, undefined, progress);
    const bodies: Readable[] = [];
    (consensus as any).baseGet = async (_: string, endpoint: string, options: object) => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const response = await (consensus as any).baseRequest(base, endpoint, { method: 'GET' }, options);
      bodies.push(response.body);
      return response;
    };
    return { consensus, bodies };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it.each([
    ['short and already received', body.subarray(0, 16)],
    ['still arriving', body],
  ])('rejects an unsupported fork and releases its body, %s', async (_, sent) => {
    respond = (res) => res.writeHead(200, { 'eth-consensus-version': 'phase0' }).end(sent);
    const { consensus, bodies } = consensusAskingTheServer();
    await expect(consensus.getState('finalized')).rejects.toThrow('Fork name [phase0] is not supported');
    await settle();
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((received) => received.destroyed)).toBe(true);
  });

  it('rejects a body the node stops sending', async () => {
    respond = (res) => {
      res.writeHead(200, { 'eth-consensus-version': forkName, 'content-length': String(body.length) });
      res.write(body.subarray(0, body.length / 2), () => res.destroy());
    };
    const { consensus, bodies } = consensusAskingTheServer();
    const failure = await consensus.getState('finalized').catch((e) => e);
    expect(bodies.length).toBeGreaterThan(0);
    expect(failure).toBe(bodies.at(-1)?.errored);
    expect(bodies.every((received) => received.destroyed)).toBe(true);
  });

  it.each([
    ['with', new DownloadProgress()],
    ['without', undefined],
  ])('takes a part of a body the node never ends, %s the CLI progress', async (_, progress) => {
    const { start, end } = getFixedStateFieldRange(forkName, 'blockRoots');
    respond = (res) => {
      res.writeHead(200, { 'eth-consensus-version': forkName, 'content-length': String(body.length) });
      res.write(body.subarray(0, end));
    };
    const { consensus, bodies } = consensusAskingTheServer(progress);
    const part = await consensus.getBlockRoots('finalized');
    await settle();
    expect(Buffer.compare(part.bytes, body.subarray(start, end))).toBe(0);
    expect(bodies.map((received) => received.destroyed)).toEqual([true]);
    expect((progress as any)?.spinner).toBeUndefined();
  });

  it('rejects a body of another length than declared', async () => {
    const consensus = consensusServing(forkName, body, body.length, body.length + 1);
    await expect(consensus.getState('finalized')).rejects.toThrow(
      `is ${body.length} bytes, declared ${body.length + 1}`,
    );
  });
});

describe('Consensus validators request', () => {
  const PUBKEY = `0x${'AB'.repeat(48)}`;
  const validator = { pubkey: PUBKEY, slashed: false, exit_epoch: '5', withdrawable_epoch: '6' };

  function consensusAnswering(indices: number[], pubkey: string | null = PUBKEY) {
    const consensus = consensusServing(SUPPORTED_FORKS[0], new Uint8Array(), 1);
    const data = indices.map((index) => ({ index: String(index), balance: '32', validator: { ...validator, pubkey } }));
    (consensus as any).basePost = async () => ({ body: { json: async () => ({ execution_optimistic: false, data }) } });
    return consensus;
  }

  it('gives the public key in lower case and accepts a missing tail', async () => {
    const validators = await consensusAnswering([7, 8]).getValidatorsInfo('finalized', [7, 8, 9, 10]);
    expect(Object.keys(validators)).toEqual(['7', '8']);
    expect(validators[7]).toEqual({
      pubKey: PUBKEY.toLowerCase(),
      balance: 32n,
      slashed: false,
      exitEpoch: 5n,
      withdrawableEpoch: 6n,
    });
  });

  it.each(['0x', PUBKEY.slice(0, -2), `${PUBKEY}00`, PUBKEY.slice(2), null])(
    'rejects the malformed public key %s',
    async (pubkey) => {
      await expect(consensusAnswering([7], pubkey).getValidatorsInfo('finalized', [7])).rejects.toThrow(
        'Validator [7] of state [finalized] has a malformed public key',
      );
    },
  );

  it('rejects a validator missing below a returned one', async () => {
    await expect(consensusAnswering([7, 9]).getValidatorsInfo('finalized', [7, 8, 9])).rejects.toThrow(
      'Validator [8] is missing',
    );
  });
});
