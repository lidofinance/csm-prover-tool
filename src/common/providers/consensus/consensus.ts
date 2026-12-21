import { ForkName } from '@lodestar/params';
import { type RootHex, ssz } from '@lodestar/types';
import { Inject, Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { oraPromise as spinnerFor } from 'ora';

import { DownloadProgress } from './download-progress.js';
import {
  type BytesRange,
  type StateFields,
  type SupportedBlock,
  type SupportedForkKey,
  getFixedStateFieldRange,
  getSsz,
  getStateFieldRanges,
  parseFork,
} from './forks.js';
import { type BlockHeaderResponse, type BlockId, type StateId, isDynamicBlockId } from './response.interface.js';
import { ConfigService } from '../../config/config.service.js';
import { LruCache } from '../../helpers/lru.js';
import { toRootHex } from '../../helpers/proofs.js';
import { type AppLogger } from '../../logger/app-logger.type.js';
import { PrometheusService, TrackCLRequest } from '../../prometheus/index.js';
import { BaseRestProvider, type RestResponse } from '../base/rest-provider.js';
import { type RequestOptions } from '../base/utils/func.js';

type BlockHeaderResponseJson = {
  root: RootHex;
  canonical: boolean;
  header: unknown;
};

type GenesisResponse = {
  genesis_time: string;
  genesis_validators_root: string;
  genesis_fork_version: string;
};

type BeaconConfig = {
  SLOTS_PER_EPOCH: string;
  SECONDS_PER_SLOT: string;
  CAPELLA_FORK_EPOCH: string;
  FAR_FUTURE_EPOCH: string;
  MAX_EFFECTIVE_BALANCE_ELECTRA: string;
  MIN_ACTIVATION_BALANCE: string;
  SLOTS_PER_HISTORICAL_ROOT: string;
  MIN_VALIDATOR_WITHDRAWABILITY_DELAY: string;
};

const isCacheableConsensusId = (id: string | number): boolean => {
  if (typeof id === 'number') return false;
  if (isDynamicBlockId(id)) return false;
  return true;
};

// The returned root is computed by us, never taken from the node, so stored roots compare as strings
const checkedRoot = (actual: Uint8Array, id: BlockId, what: string): RootHex => {
  const root = toRootHex(actual);
  if (typeof id === 'string' && /^0x/i.test(id) && root !== id.toLowerCase()) {
    throw new Error(`${what} [${id}] hashes to [${root}]`);
  }
  return root;
};

export type ValidatorInfo = {
  pubKey: string;
  balance: bigint;
  slashed: boolean;
  exitEpoch: bigint;
  withdrawableEpoch: bigint;
};

type ValidatorsResponseJson = {
  execution_optimistic: boolean;
  data: {
    index: string;
    balance: string;
    validator: { pubkey: string; slashed: boolean; exit_epoch: string; withdrawable_epoch: string };
  }[];
};

export interface State {
  bodyBytes: Uint8Array;
  forkName: SupportedForkKey;
}

export interface StatePart {
  bytes: Uint8Array;
  forkName: SupportedForkKey;
}

// Address space reserved for a state download; memory is committed as the body arrives.
const STATE_MAX_BYTES = 4 * 1024 ** 3;
const STATE_GROW_STEP_BYTES = 16 * 1024 ** 2;

const PUBLIC_KEY_HEX = new RegExp(`^0x[0-9a-f]{${2 * ssz.BLSPubkey.lengthBytes}}$`, 'i');

const BLOCK_INFO_CACHE_SIZE = 16;
// Covers a stack replay of the default indexer period and the backup's lag
const BEACON_HEADER_CACHE_SIZE = 1024;

@Injectable()
export class Consensus extends BaseRestProvider implements OnModuleInit {
  private readonly blockInfoCache = new LruCache<BlockId, SupportedBlock>(BLOCK_INFO_CACHE_SIZE, {
    shouldCache: isCacheableConsensusId,
  });
  private readonly beaconHeaderCache = new LruCache<BlockId, BlockHeaderResponse>(BEACON_HEADER_CACHE_SIZE, {
    shouldCache: isCacheableConsensusId,
  });

  private readonly endpoints = {
    config: 'eth/v1/config/spec',
    version: 'eth/v1/node/version',
    genesis: 'eth/v1/beacon/genesis',
    blockInfo: (blockId: BlockId): string => `eth/v2/beacon/blocks/${blockId}`,
    beaconHeader: (blockId: BlockId): string => `eth/v1/beacon/headers/${blockId}`,
    executionPayloadEnvelope: (blockId: BlockId): string => `eth/v1/beacon/execution_payload_envelopes/${blockId}`,
    state: (stateId: StateId): string => `eth/v2/debug/beacon/states/${stateId}`,
    validators: (stateId: StateId): string => `eth/v1/beacon/states/${stateId}/validators`,
  };

  public genesisTimestamp: number;
  public beaconConfig: BeaconConfig;

  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) protected readonly logger: AppLogger,
    @Optional() protected readonly prometheus: PrometheusService,
    @Optional() protected readonly progress: DownloadProgress,
    protected readonly config: ConfigService,
  ) {
    super(
      config.get('CL_API_URLS') as Array<string>,
      config.get('CL_API_RESPONSE_TIMEOUT_MS'),
      config.get('CL_API_MAX_RETRIES'),
      config.get('CL_API_RETRY_DELAY_MS'),
      logger,
      prometheus,
    );
  }

  public async onModuleInit(): Promise<void> {
    this.logger.log(`Getting genesis timestamp`);
    const genesis = await this.getGenesis();
    this.genesisTimestamp = Number(genesis.genesis_time);
    this.beaconConfig = await this.getConfig();
  }

  public slotToTimestamp(slot: number): number {
    return this.genesisTimestamp + slot * Number(this.beaconConfig.SECONDS_PER_SLOT);
  }

  public epochToSlot(epoch: number): number {
    return epoch * Number(this.beaconConfig.SLOTS_PER_EPOCH);
  }

  public slotToEpoch(slot: number): number {
    return Math.floor(slot / Number(this.beaconConfig.SLOTS_PER_EPOCH));
  }

  public async getConfig(): Promise<BeaconConfig> {
    return await this.retryRequest(async (baseUrl) => {
      const { body } = await this.baseGet(baseUrl, this.endpoints.config);
      return ((await body.json()) as { data: BeaconConfig }).data;
    });
  }

  public async getGenesis(): Promise<GenesisResponse> {
    return await this.retryRequest(async (baseUrl) => {
      const { body } = await this.baseGet(baseUrl, this.endpoints.genesis);
      return ((await body.json()) as { data: GenesisResponse }).data;
    });
  }

  public async getBlockInfo(blockId: BlockId): Promise<SupportedBlock> {
    return await this.blockInfoCache.getOrFetch(blockId, () =>
      this.retryRequest(async (baseUrl) => {
        const { body, headers } = await this.baseGet(baseUrl, this.endpoints.blockInfo(blockId));
        // Read the body before parsing the fork, else a bad fork leaks it.
        const jsonBody = (await body.json()) as { data: { message: JSON } };
        const forkName = parseFork(headers['eth-consensus-version'] as string);
        const blockType = getSsz(forkName).BeaconBlock;
        const block = blockType.fromJson(jsonBody.data.message);
        checkedRoot(blockType.hashTreeRoot(block), blockId, 'Block');
        return block;
      }),
    );
  }

  public async getBeaconHeader(blockId: BlockId): Promise<BlockHeaderResponse> {
    return await this.beaconHeaderCache.getOrFetch(blockId, () =>
      this.retryRequest(async (baseUrl) => {
        const { body } = await this.baseGet(baseUrl, this.endpoints.beaconHeader(blockId));
        const jsonBody = (await body.json()) as { finalized: boolean; data: BlockHeaderResponseJson };
        const header = ssz.phase0.SignedBeaconBlockHeader.fromJson(jsonBody.data.header);
        const root = checkedRoot(ssz.phase0.BeaconBlockHeader.hashTreeRoot(header.message), blockId, 'Beacon header');
        return { ...jsonBody.data, root, finalized: jsonBody.finalized, header };
      }),
    );
  }

  public async getExecutionPayloadEnvelope(blockRoot: RootHex, blockHash: RootHex) {
    return await this.retryRequest(async (baseUrl) => {
      const { body } = await this.baseGet(baseUrl, this.endpoints.executionPayloadEnvelope(blockRoot));
      const json = (await body.json()) as { version: string; execution_optimistic: boolean; data: unknown };
      if (json.version !== ForkName.gloas || json.execution_optimistic) {
        throw new Error(`Execution payload envelope [${blockRoot}] is not validated Gloas data`);
      }
      const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.fromJson(json.data);
      if (toRootHex(envelope.message.beaconBlockRoot) !== blockRoot.toLowerCase()) {
        throw new Error(`Execution payload envelope does not match beacon block [${blockRoot}]`);
      }
      if (toRootHex(envelope.message.payload.blockHash) !== blockHash) {
        throw new Error(
          `Execution payload envelope of [${blockRoot}] does not match the block's execution payload bid`,
        );
      }
      return envelope.message;
    });
  }

  public async getValidatorsInfo(stateId: StateId, indices: number[]): Promise<Record<number, ValidatorInfo>> {
    if (!indices.length) return {};
    const requested = new Set(indices);
    return await this.retryRequest(async (baseUrl) => {
      const { body } = await this.basePost(baseUrl, this.endpoints.validators(stateId), {
        ids: indices.map(String),
      });
      const json = (await body.json()) as ValidatorsResponseJson;
      if (json.execution_optimistic) {
        throw new Error(`Validators of state [${stateId}] are optimistic`);
      }
      const result: Record<number, ValidatorInfo> = {};
      let maxIndex = -1;
      for (const { index, balance, validator } of json.data) {
        const i = Number(index);
        if (!requested.has(i) || i in result) {
          throw new Error(`Unexpected or repeated validator index [${index}] in state [${stateId}]`);
        }
        if (!PUBLIC_KEY_HEX.test(validator.pubkey)) {
          throw new Error(`Validator [${index}] of state [${stateId}] has a malformed public key`);
        }
        result[i] = {
          pubKey: validator.pubkey.toLowerCase(),
          balance: BigInt(balance),
          slashed: validator.slashed,
          exitEpoch: BigInt(validator.exit_epoch),
          withdrawableEpoch: BigInt(validator.withdrawable_epoch),
        };
        maxIndex = Math.max(maxIndex, i);
      }
      // Validator indices only grow, so a node may lack only the tail of the requested ones.
      const missing = indices.find((i) => i < maxIndex && !(i in result));
      if (missing !== undefined) {
        throw new Error(`Validator [${missing}] is missing in state [${stateId}] below returned [${maxIndex}]`);
      }
      return result;
    });
  }

  public async getState(stateId: StateId, signal?: AbortSignal): Promise<State> {
    const { bytes, forkName } = await this.fetchState(stateId, signal);
    return { bodyBytes: bytes, forkName };
  }

  public async getBlockRoots(stateId: StateId): Promise<StatePart> {
    return await this.fetchState(stateId, undefined, 'blockRoots');
  }

  // The body is read only to the end of a selected range: the early stop drops the connection
  private async fetchState(stateId: StateId, signal?: AbortSignal, fixedField?: keyof StateFields): Promise<StatePart> {
    const requestPromise = this.retryRequest<StatePart>(async (baseUrl) => {
      const { body, headers } = await this.baseGet(baseUrl, this.endpoints.state(stateId), {
        signal,
        headers: { accept: 'application/octet-stream' },
      });
      // The progress line would show the early stop of a selected range as a failure
      if (!fixedField) this.progress?.show('State downloading', { body, headers });
      let forkName: SupportedForkKey;
      let buffer: SharedArrayBuffer;
      let range: BytesRange;
      try {
        forkName = parseFork(headers['eth-consensus-version'] as string);
        range = fixedField ? getFixedStateFieldRange(forkName, fixedField) : { start: 0, end: STATE_MAX_BYTES };
        // Shared with workers by reference instead of a structured-clone copy per worker.
        buffer = new SharedArrayBuffer(0, { maxByteLength: STATE_MAX_BYTES });
      } catch (e) {
        // Reject a bad response before downloading the body; dump it so the socket isn't leaked.
        await body.dump().catch(() => {});
        throw e;
      }
      const length = Number(headers['content-length']);
      const declared = Number.isSafeInteger(length) && length > 0 ? length : undefined;
      const target = new Uint8Array(buffer);
      const { start, end } = range;
      let received = 0;
      for await (const chunk of body) {
        if (received + chunk.length > STATE_MAX_BYTES) {
          throw new Error(`State body for [${stateId}] exceeds ${STATE_MAX_BYTES} bytes`);
        }
        const from = Math.max(received, start);
        const to = Math.min(received + chunk.length, end);
        if (from < to) {
          if (to - start > buffer.byteLength) {
            buffer.grow(Math.min(end - start, Math.max(to - start, buffer.byteLength + STATE_GROW_STEP_BYTES)));
          }
          target.set(chunk.subarray(from - received, to - received), from - start);
        }
        received += chunk.length;
        if (fixedField && received >= end) break;
      }
      if (fixedField) {
        if (received < end) throw new Error(`State body too small for [${stateId}]: ${received} < ${end}`);
        return { bytes: new Uint8Array(buffer, 0, end - start), forkName };
      }
      if (declared !== undefined && received !== declared) {
        throw new Error(`State body for [${stateId}] is ${received} bytes, declared ${declared}`);
      }
      const stateMinSize = ssz[forkName].BeaconState.minSize;
      if (received < stateMinSize) {
        throw new Error(`State body too small for [${stateId}]: ${received} < ${stateMinSize}`);
      }
      // Validate field bytes offsets and fail on a corrupt body
      getStateFieldRanges(forkName, target, received);
      return { bytes: new Uint8Array(buffer, 0, received), forkName };
    });
    if (this.progress) {
      return await spinnerFor(requestPromise, { text: `Getting state response for state id [${stateId}]` });
    }
    this.logger.log(`Getting state response for state id [${stateId}]`);
    return await requestPromise;
  }

  @TrackCLRequest
  protected baseGet(baseUrl: string, endpoint: string, options?: RequestOptions): Promise<RestResponse> {
    return super.baseGet(baseUrl, endpoint, options);
  }

  @TrackCLRequest
  protected basePost(
    baseUrl: string,
    endpoint: string,
    body: unknown,
    options?: RequestOptions,
  ): Promise<RestResponse> {
    return super.basePost(baseUrl, endpoint, body, options);
  }
}
