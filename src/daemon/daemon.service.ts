import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

import buildInfo from '../build-info.js';
import { KeysIndexer } from './services/keys-indexer.js';
import { RootsProcessor } from './services/roots-processor.js';
import { RootsProvider } from './services/roots-provider.js';
import { SingletonTask } from './utils/singleton-task.decorator.js';
import sleep from './utils/sleep.js';
import { ConfigService } from '../common/config/config.service.js';
import { MINUTE_MS, SECOND_MS } from '../common/config/env.validation.js';
import { ReadinessService } from '../common/health/readiness.service.js';
import { toRootHex } from '../common/helpers/proofs.js';
import { type AppLogger } from '../common/logger/app-logger.type.js';
import { APP_NAME, PrometheusService, TrackTask } from '../common/prometheus/index.js';
import { ProverService } from '../common/prover/prover.service.js';
import { Consensus } from '../common/providers/consensus/consensus.js';
import { type BlockHeaderResponse } from '../common/providers/consensus/response.interface.js';

const SLOT_MS = 12 * SECOND_MS;

@Injectable()
export class DaemonService implements OnModuleInit {
  private lastFinalizedHeader: BlockHeaderResponse | null = null;
  private rootProcessing: Promise<void> | null = null;

  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) protected readonly logger: AppLogger,
    protected readonly config: ConfigService,
    protected readonly prometheus: PrometheusService,
    protected readonly readiness: ReadinessService,
    protected readonly consensus: Consensus,
    protected readonly keysIndexer: KeysIndexer,
    protected readonly rootsProvider: RootsProvider,
    protected readonly rootsProcessor: RootsProcessor,
    protected readonly prover: ProverService,
  ) {}

  async onModuleInit() {
    this.logger.log('Working mode: DAEMON');
    this.logger.log(`Runtime configuration: ${JSON.stringify(this.config.snapshot())}`);
    const filteredOperatorIds = this.config.get('DAEMON_NODE_OPERATOR_IDS');
    if (filteredOperatorIds?.length) {
      this.logger.warn(`Running for Node Operator IDs: ${filteredOperatorIds.join(', ')}`);
    }
    const env = this.config.get('NODE_ENV');
    const version = buildInfo.version;
    const commit = buildInfo.commit;
    const branch = buildInfo.branch;
    const name = APP_NAME;

    this.prometheus.buildInfo.labels({ env, name, version, commit, branch }).inc();
    this.prometheus.genesisTime.set(this.consensus.genesisTimestamp);
    this.prometheus.rootsProcessingLagSlots.set(this.config.get('ROOTS_PROCESSING_LAG_SLOTS'));
  }

  public async loop(): Promise<never> {
    while (true) {
      try {
        if (!this.keysIndexer.isInitialized()) await this.keysIndexer.initOrReadServiceData();
        this.readiness.markReady();
        await this.baseRun();
      } catch (e) {
        this.logger.error(e);
        if (!this.keysIndexer.isInitialized()) {
          this.logger.warn('Keys indexer is not initialized, next attempt in 1 min');
          await sleep(MINUTE_MS);
        }
      } finally {
        const processing = this.rootProcessing;
        if (!processing) {
          await sleep(SECOND_MS);
        } else {
          // Wake when the series of roots finishes or a slot passes (finalized heartbeat), but never sooner than a second
          const minGap = sleep(SECOND_MS);
          const doneOrSlot = Promise.race([processing, sleep(SLOT_MS)]);
          await Promise.all([minGap, doneOrSlot]);
        }
      }
    }
  }

  private async baseRun() {
    const finalizedHeader = await this.consensus.getBeaconHeader('finalized');
    this.logger.log(`💎 Finalized slot [${finalizedHeader.header.message.slot}]. Root [${finalizedHeader.root}]`);

    const isFinalizedChanged = this.isFinalizedHeaderChanged(finalizedHeader);

    if (isFinalizedChanged && this.keysIndexer.isTimeToUpdate(finalizedHeader)) {
      this.updateKeysIndexer(finalizedHeader).catch((e) => this.logger.error(e));
    }

    if (isFinalizedChanged) {
      this.processBadPerformers(finalizedHeader).catch((e) => this.logger.error(e));
    }

    this.lastFinalizedHeader = finalizedHeader;

    // Previous roots still processing — skip; the loop's backoff wakes us the moment they finish.
    if (this.rootProcessing) return;

    this.rootProcessing = this.runNextRoots(finalizedHeader)
      .catch((e) => this.logger.error(e))
      .finally(() => {
        this.rootProcessing = null;
      });
  }

  // The walk and the processing share one promise: they never overlap, and baseRun keeps polling meanwhile
  private async runNextRoots(finalizedHeader: BlockHeaderResponse) {
    let header = finalizedHeader;
    while (true) {
      const nextRoot = await this.rootsProvider.getNext(header);
      if (!nextRoot) {
        this.logger.log(`💤 Wait ${SLOT_MS / SECOND_MS}s for the next root`);
        await sleep(SLOT_MS);
        return;
      }
      await this.processNextRoot(nextRoot);
      header = this.lastFinalizedHeader ?? header;
    }
  }

  private isFinalizedHeaderChanged(finalizedHeader: BlockHeaderResponse): boolean {
    return !this.lastFinalizedHeader || this.lastFinalizedHeader.root !== finalizedHeader.root;
  }

  @SingletonTask()
  @TrackTask('update-keys-indexer')
  private async updateKeysIndexer(finalizedHeader: BlockHeaderResponse) {
    await this.keysIndexer.update(finalizedHeader);
  }

  @SingletonTask()
  @TrackTask('process-next-root')
  private async processNextRoot(nextRoot: string) {
    await this.rootsProcessor.processNext(nextRoot);
  }

  @SingletonTask()
  @TrackTask('process-bad-performers')
  private async processBadPerformers(finalizedHeader: BlockHeaderResponse) {
    const header = await this.findLaggedHeader(finalizedHeader);
    await this.prover.handleBadPerformers(header, this.keysIndexer.getFullKeyInfoByPubKey);
  }

  private async findLaggedHeader(finalizedHeader: BlockHeaderResponse): Promise<BlockHeaderResponse> {
    const lag = this.config.get('ROOTS_PROCESSING_LAG_SLOTS');
    if (lag === 0) return finalizedHeader;
    const laggedSlot = Math.max(0, Number(finalizedHeader.header.message.slot) - lag);
    let header = finalizedHeader;
    while (Number(header.header.message.slot) > laggedSlot) {
      header = await this.consensus.getBeaconHeader(toRootHex(header.header.message.parentRoot));
    }
    return header;
  }
}
