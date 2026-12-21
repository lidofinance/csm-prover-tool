import type { RootHex } from '@lodestar/types';
import { Inject, Injectable } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

import { type RootSlot, RootsStack, type VerifiedRootSlot } from './roots-stack.js';
import { ConfigService } from '../../common/config/config.service.js';
import { toRootHex } from '../../common/helpers/proofs.js';
import { type AppLogger } from '../../common/logger/app-logger.type.js';
import { Consensus } from '../../common/providers/consensus/consensus.js';
import { type BlockHeaderResponse } from '../../common/providers/consensus/response.interface.js';
import { Execution } from '../../common/providers/execution/execution.js';

const toVerifiedRootSlot = (header: BlockHeaderResponse): VerifiedRootSlot => ({
  blockRoot: header.root,
  slotNumber: Number(header.header.message.slot),
  parentRoot: toRootHex(header.header.message.parentRoot),
});

@Injectable()
export class RootsProvider {
  private elHorizonSlot = 0;

  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) protected readonly logger: AppLogger,
    protected readonly config: ConfigService,
    protected readonly consensus: Consensus,
    protected readonly execution: Execution,
    protected readonly rootsStack: RootsStack,
  ) {}

  public async getNext(finalizedHeader: BlockHeaderResponse): Promise<RootHex | undefined> {
    const lastProcessed = this.rootsStack.getLastProcessed();
    if (!lastProcessed) {
      // Cold start: skip possible further lag gate (candidate = parent of the EL horizon root).
      return await this.getKnown();
    }

    const finalized = await this.withProcessingLag(toVerifiedRootSlot(finalizedHeader));
    if (finalized.slotNumber < lastProcessed.slotNumber) {
      this.logger.log(
        `💤 Finalized [${finalized.blockRoot}] at slot ${finalized.slotNumber} is behind last processed. Waiting`,
      );
      return undefined;
    }

    this.logger.log(`⏮️ Last processed slot [${lastProcessed.slotNumber}]. Root [${lastProcessed.blockRoot}]`);
    // rootAtSlot is lastProcessed unless we processed a fork; childOfRootAtSlot is the next root to process
    const { rootAtSlot, childOfRootAtSlot } = await this.walkDownToSlot(finalized, lastProcessed.slotNumber);
    if (rootAtSlot.blockRoot !== lastProcessed.blockRoot) {
      const rewindTarget = await this.findRewindTarget(lastProcessed, rootAtSlot);
      await this.rootsStack.rewind(rewindTarget);
      this.logger.error(
        `⚠️ Last processed [${lastProcessed.blockRoot}] at slot ${lastProcessed.slotNumber} is not confirmed on the finalized chain. Rewound to [${rewindTarget.blockRoot}] at slot ${rewindTarget.slotNumber}`,
      );
      return undefined;
    }

    const stacked = this.rootsStack.getNextEligible();
    if (stacked) {
      // Checked from the next root down: a stacked root above it would move lastProcessed over unprocessed roots
      if (await this.isOnFinalizedChain(stacked, childOfRootAtSlot ?? rootAtSlot)) {
        if (!(await this.isProvable(stacked))) return undefined;
        this.logger.warn(`Next root to process [${stacked.blockRoot}]. Taken from 📚 stack of unprocessed roots`);
        return stacked.blockRoot;
      }
      this.logger.warn(
        `⚠️ Stacked root [${stacked.blockRoot}] at slot ${stacked.slotNumber} is not on the finalized chain up to the next root. Dropped from the stack`,
      );
      await this.rootsStack.purge(stacked);
    }

    if (!childOfRootAtSlot) return undefined;
    if (!(await this.isProvable(childOfRootAtSlot))) return undefined;
    this.logger.log(`⏭️ Next root to process [${childOfRootAtSlot.blockRoot}]. Child of last processed`);
    return childOfRootAtSlot.blockRoot;
  }

  // A proof anchors to the finalized EL block's parent beacon root, whose block_roots must already hold the root
  private async isProvable(rootSlot: RootSlot): Promise<boolean> {
    // The EL finalized block only moves forward, so a root below an earlier horizon stays provable.
    if (rootSlot.slotNumber < this.elHorizonSlot) return true;
    const { root: horizonRoot } = await this.execution.getFinalizedBeaconAnchor();
    const horizonSlot = Number((await this.consensus.getBeaconHeader(horizonRoot)).header.message.slot);
    this.elHorizonSlot = horizonSlot;
    if (rootSlot.slotNumber < horizonSlot) return true;
    this.logger.log(`⏳ Root slot ${rootSlot.slotNumber} is not provable yet; EL horizon is ${horizonSlot}`);
    return false;
  }

  private async getKnown(): Promise<RootHex> {
    const configured = this.config.get('START_ROOT')?.toLowerCase();
    if (configured) {
      this.logger.log(`No processed roots. Start from ⚙️ configured root [${configured}]`);
      return configured;
    }
    const { root: horizonRoot } = await this.execution.getFinalizedBeaconAnchor();
    const parentRoot = toRootHex((await this.consensus.getBlockInfo(horizonRoot)).parentRoot);
    this.logger.log(`No processed roots. Start from 🔐 parent of EL proof horizon [${parentRoot}]`);
    return parentRoot;
  }

  // A backup instance treats the root ROOTS_PROCESSING_LAG_SLOTS below finalized as the finalized one
  private async withProcessingLag(finalized: VerifiedRootSlot): Promise<VerifiedRootSlot> {
    const lag = this.config.get('ROOTS_PROCESSING_LAG_SLOTS');
    const { rootAtSlot } = await this.walkDownToSlot(finalized, Math.max(0, finalized.slotNumber - lag));
    return rootAtSlot;
  }

  // rootAtSlot is the nearest root below when the slot is empty
  private async walkDownToSlot(
    from: VerifiedRootSlot,
    slot: number,
  ): Promise<{ rootAtSlot: VerifiedRootSlot; childOfRootAtSlot?: VerifiedRootSlot }> {
    let root = from;
    let childOfRoot: VerifiedRootSlot | undefined;
    while (root.slotNumber > slot) {
      childOfRoot = root;
      root =
        this.rootsStack.getVerifiedRootSlot(root.parentRoot) ?? (await this.fetchVerifiedRootSlot(root.parentRoot));
    }
    return { rootAtSlot: root, childOfRootAtSlot: childOfRoot };
  }

  private async fetchVerifiedRootSlot(root: RootHex): Promise<VerifiedRootSlot> {
    const verifiedRootSlot = toVerifiedRootSlot(await this.consensus.getBeaconHeader(root));
    this.rootsStack.addVerifiedRootSlot(verifiedRootSlot);
    // Saved at each epoch start, so a restart repeats about one epoch of the walk
    if (verifiedRootSlot.slotNumber % this.consensus.epochToSlot(1) === 0) {
      this.logger.log(`⛓️ Walking back from finalized: reached slot ${verifiedRootSlot.slotNumber}`);
      await this.rootsStack.saveVerifiedRootSlots();
    }
    return verifiedRootSlot;
  }

  // `from` is on the finalized chain, and so is every root reached from it by parent roots
  private async isOnFinalizedChain(rootSlot: RootSlot, from: VerifiedRootSlot): Promise<boolean> {
    const { rootAtSlot } = await this.walkDownToSlot(from, rootSlot.slotNumber);
    return rootAtSlot.blockRoot === rootSlot.blockRoot;
  }

  private async findRewindTarget(lastProcessed: RootSlot, from: VerifiedRootSlot): Promise<RootSlot> {
    const rewindPoints = this.rootsStack.getRewindPoints();
    for (const rewindPoint of rewindPoints.toReversed()) {
      if (await this.isOnFinalizedChain(rewindPoint, from)) return rewindPoint;
    }
    // None is on the finalized chain: the fork is older than every root we remember processing
    const rewindSlots = this.consensus.epochToSlot(this.config.get('ROOTS_ORPHAN_REWIND_EPOCHS'));
    const oldestProcessed = rewindPoints[0] ?? lastProcessed;
    const { rootAtSlot } = await this.walkDownToSlot(from, Math.max(0, oldestProcessed.slotNumber - rewindSlots));
    return rootAtSlot;
  }
}
