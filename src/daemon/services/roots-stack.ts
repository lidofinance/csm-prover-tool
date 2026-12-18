import { join } from 'node:path';

import type { RootHex } from '@lodestar/types';
import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

import { KeysIndexer } from './keys-indexer.js';
import { ConfigService } from '../../common/config/config.service.js';
import { SECOND_MS } from '../../common/config/env.validation.js';
import { getModuleStorageDir } from '../../common/helpers/storage.js';
import { type AppLogger } from '../../common/logger/app-logger.type.js';
import {
  METRIC_DATA_ACTUALITY,
  METRIC_LAST_PROCESSED_SLOT_NUMBER,
  METRIC_ROOTS_STACK_OLDEST_SLOT,
  METRIC_ROOTS_STACK_SIZE,
  PrometheusService,
} from '../../common/prometheus/index.js';
import { Consensus } from '../../common/providers/consensus/consensus.js';

export type RootSlot = { blockRoot: RootHex; slotNumber: number };

export type VerifiedRootSlot = RootSlot & { parentRoot: RootHex };

type RootsStackServiceInfo = {
  lastProcessedRootSlot: RootSlot | undefined;
  // Hash-verified roots from lastProcessed up to finalized, so a restart does not fetch them again
  verifiedRootSlots?: { [root: RootHex]: VerifiedRootSlot };
  // Earlier lastProcessed values, oldest first, sparser further back
  rewindPoints?: RootSlot[];
};

type RootsStackServiceStorage = { [slot: number]: RootHex };

@Injectable()
export class RootsStack implements OnModuleInit, OnApplicationBootstrap {
  private info: Low<RootsStackServiceInfo>;
  private storage: Low<RootsStackServiceStorage>;

  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) protected readonly logger: AppLogger,
    protected readonly config: ConfigService,
    protected readonly prometheus: PrometheusService,
    protected readonly keysIndexer: KeysIndexer,
    protected readonly consensus: Consensus,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.initOrReadServiceData();
  }

  async onApplicationBootstrap(): Promise<void> {
    this.setMetrics();
  }

  public getNextEligible(): RootSlot | undefined {
    const sortedSlots = Object.keys(this.storage.data)
      .map(Number)
      .sort((a, b) => a - b);
    for (const slot of sortedSlots) {
      if (this.keysIndexer.isTrustedForSlot(slot)) {
        return { blockRoot: this.storage.data[slot], slotNumber: slot };
      }
    }
  }

  public async push(rs: RootSlot): Promise<void> {
    const existing = this.storage.data[rs.slotNumber];
    if (existing !== undefined) {
      if (existing !== rs.blockRoot) {
        this.logger.warn(
          `⚠️ Slot ${rs.slotNumber} already in stack with a different root. Keeping existing=${existing}, ignoring new=${rs.blockRoot}.`,
        );
      }
      return;
    }
    this.storage.data[rs.slotNumber] = rs.blockRoot;
    await this.storage.write();
  }

  public async purge(rs: RootSlot): Promise<void> {
    if (this.storage.data[rs.slotNumber] == undefined) return;
    delete this.storage.data[rs.slotNumber];
    await this.storage.write();
  }

  public getLastProcessed(): RootSlot | undefined {
    return this.info.data.lastProcessedRootSlot;
  }

  public async setLastProcessed(item: RootSlot): Promise<void> {
    this.info.data.rewindPoints = this.nextRewindPoints(item);
    this.info.data.lastProcessedRootSlot = item;
    this.info.data.verifiedRootSlots = Object.fromEntries(
      Object.entries(this.info.data.verifiedRootSlots ?? {}).filter(
        ([, verifiedRootSlot]) => verifiedRootSlot.slotNumber >= item.slotNumber,
      ),
    );
    await this.info.write();
  }

  public getVerifiedRootSlot(root: RootHex): VerifiedRootSlot | undefined {
    return this.info.data.verifiedRootSlots?.[root];
  }

  public addVerifiedRootSlot(verifiedRootSlot: VerifiedRootSlot): void {
    (this.info.data.verifiedRootSlots ??= {})[verifiedRootSlot.blockRoot] = verifiedRootSlot;
  }

  public async saveVerifiedRootSlots(): Promise<void> {
    await this.info.write();
  }

  public getRewindPoints(): RootSlot[] {
    return this.info.data.rewindPoints ?? [];
  }

  public async rewind(rs: RootSlot): Promise<void> {
    // lastProcessed first: a crash before the stack is trimmed leaves roots above it, and the provider drops those
    await this.setLastProcessed(rs);
    for (const slot of Object.keys(this.storage.data).map(Number)) {
      if (slot > rs.slotNumber) delete this.storage.data[slot];
    }
    await this.storage.write();
    this.prometheus.rootsRewindsCount.inc();
  }

  // Each kept point is at most half as far back as the one kept before it, so a few points cover a fork of any depth
  private nextRewindPoints(newLastProcessed: RootSlot): RootSlot[] {
    const { lastProcessedRootSlot, rewindPoints = [] } = this.info.data;
    const distanceBack = (rewindPoint: RootSlot) => newLastProcessed.slotNumber - rewindPoint.slotNumber;
    const candidates = lastProcessedRootSlot ? [...rewindPoints, lastProcessedRootSlot] : rewindPoints;
    // A replay or a rewind moves lastProcessed down, and the points above it go
    const [oldest, ...newer] = candidates.filter((rewindPoint) => distanceBack(rewindPoint) > 0);
    if (!oldest) return [];
    const kept = [oldest];
    for (const rewindPoint of newer) {
      const lastKept = kept[kept.length - 1];
      if (2 * distanceBack(rewindPoint) <= distanceBack(lastKept)) kept.push(rewindPoint);
    }
    return kept;
  }

  private async initOrReadServiceData() {
    const storageDir = getModuleStorageDir(this.config.get('STAKING_MODULE_ADDRESS'));
    this.info = new Low<RootsStackServiceInfo>(new JSONFile(join(storageDir, 'roots-stack-info.json')), {
      lastProcessedRootSlot: undefined,
    });
    this.storage = new Low<RootsStackServiceStorage>(new JSONFile(join(storageDir, 'roots-stack-storage.json')), {});
    await this.info.read();
    await this.storage.read();
  }

  private setMetrics() {
    const lastProcessed = () => Number(this.info.data.lastProcessedRootSlot?.slotNumber);
    const getSlotTimeDiffWithNow = () => Date.now() - this.consensus.slotToTimestamp(lastProcessed()) * SECOND_MS;
    const rootsStackSize = () => Object.keys(this.storage.data).length;
    const rootsStackOldestSlot = () => Math.min(...Object.keys(this.storage.data).map(Number));
    this.prometheus.getOrCreateMetric('Gauge', {
      name: METRIC_DATA_ACTUALITY,
      help: 'Data actuality',
      labelNames: [],
      collect() {
        this.set(getSlotTimeDiffWithNow());
      },
    });
    this.prometheus.getOrCreateMetric('Gauge', {
      name: METRIC_LAST_PROCESSED_SLOT_NUMBER,
      help: 'Last processed slot',
      labelNames: [],
      collect() {
        this.set(lastProcessed());
      },
    });
    this.prometheus.getOrCreateMetric('Gauge', {
      name: METRIC_ROOTS_STACK_SIZE,
      help: 'Roots stack size',
      labelNames: [],
      collect() {
        this.set(rootsStackSize());
      },
    });
    this.prometheus.getOrCreateMetric('Gauge', {
      name: METRIC_ROOTS_STACK_OLDEST_SLOT,
      help: 'Roots stack oldest slot',
      labelNames: [],
      collect() {
        this.set(rootsStackOldestSlot());
      },
    });
  }
}
