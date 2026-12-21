import { KeysIndexer, VALIDATORS_PAGE_SIZE } from '../src/daemon/services/keys-indexer.js';

const header = { root: '0xblock', header: { message: { slot: 100, stateRoot: new Uint8Array(32).fill(7) } } };
const pubKeyOf = (index: number) => `0x${index.toString(16).padStart(96, '0')}`;
const keyOf = (index: number) => ({ operatorId: 1, keyIndex: index, pubKey: pubKeyOf(index) });
const INDEXED = 10;
const STATE_ROOT = `0x${'07'.repeat(32)}`;
const ALREADY_STORED = { 3: keyOf(3) };

function setup(indexed: number, inState: number, moduleValidators: number[], answerLimit = Infinity) {
  const pages: [string, number][] = [];
  const logged: string[] = [];
  const consensus = {
    getBlockInfo: async () => ({ body: { executionPayload: { blockNumber: 1 } } }),
    getValidatorsInfo: async (stateId: string, indices: number[]) => {
      pages.push([stateId, indices[0]]);
      const known = indices.filter((i) => i < inState).slice(0, answerLimit);
      return Object.fromEntries(known.map((i) => [i, { pubKey: pubKeyOf(i) }]));
    },
  };
  const indexer = new KeysIndexer(
    { log: (line: string) => logged.push(line) } as any,
    {} as any,
    {} as any,
    consensus as any,
    {} as any,
    {} as any,
  );
  const info = { data: { storageStateSlot: 1, lastValidatorsCount: indexed }, write: async () => {} };
  const storage = { data: { ...ALREADY_STORED } as Record<string, unknown>, write: async () => {} };
  const keys = moduleValidators.map(keyOf);
  Object.assign(indexer, { info, storage, readNewKeys: async () => new Map(keys.map((key) => [key.pubKey, key])) });
  return { indexer, consensus, info, storage, pages, logged };
}

describe('KeysIndexer update', () => {
  // Counts around the point where the new validators need one more page
  it.each([0, 1, VALIDATORS_PAGE_SIZE - 1, VALIDATORS_PAGE_SIZE, VALIDATORS_PAGE_SIZE + 1])(
    'indexes %i new validators page by page',
    async (added) => {
      const inState = INDEXED + added;
      const { indexer, info, storage, pages, logged } = setup(INDEXED, inState, [3, INDEXED, inState - 1, inState]);
      await indexer.update(header as any);
      expect(info.data).toEqual({ storageStateSlot: 100, lastValidatorsCount: inState });
      const starts = Array.from(
        { length: Math.ceil(added / VALIDATORS_PAGE_SIZE) },
        (_, i) => INDEXED + i * VALIDATORS_PAGE_SIZE,
      ).concat(inState);
      expect(pages).toEqual(starts.map((start) => [STATE_ROOT, start]));
      expect(logged.filter((line) => line.startsWith('Get validators'))).toEqual(
        starts.map((start) => `Get validators from [${start}]. State root [${STATE_ROOT}]`),
      );
      const found = [INDEXED, inState - 1].filter((i) => i >= INDEXED && i < inState);
      expect(storage.data).toEqual({ ...ALREADY_STORED, ...Object.fromEntries(found.map((i) => [i, keyOf(i)])) });
    },
  );

  it('indexes every validator of a node that cuts its answers short', async () => {
    const ANSWER_LIMIT = 7;
    const inState = INDEXED + 3 * ANSWER_LIMIT - 1;
    const starts = [0, 1, 2].map((i) => INDEXED + i * ANSWER_LIMIT);
    const { indexer, info, storage, pages } = setup(INDEXED, inState, starts, ANSWER_LIMIT);
    await indexer.update(header as any);
    expect(info.data).toEqual({ storageStateSlot: 100, lastValidatorsCount: inState });
    expect(pages.map(([, start]) => start)).toEqual(starts.concat(inState));
    expect(storage.data).toEqual({ ...ALREADY_STORED, ...Object.fromEntries(starts.map((i) => [i, keyOf(i)])) });
  });

  it('keeps what it had when a page fails', async () => {
    const { indexer, consensus, info, storage } = setup(INDEXED, INDEXED + VALIDATORS_PAGE_SIZE + 1, [INDEXED]);
    const answer = consensus.getValidatorsInfo;
    consensus.getValidatorsInfo = async (stateId, indices) => {
      if (indices[0] !== INDEXED) throw new Error('node is down');
      return answer(stateId, indices);
    };
    await expect(indexer.update(header as any)).rejects.toThrow('node is down');
    expect(info.data).toEqual({ storageStateSlot: 1, lastValidatorsCount: INDEXED });
    expect(storage.data).toEqual(ALREADY_STORED);
  });
});
