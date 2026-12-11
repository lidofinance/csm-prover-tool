import type { RootHex } from '@lodestar/types';
import { Inject, Injectable } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

import { KeysIndexer } from './keys-indexer.js';
import { type RootSlot, RootsStack } from './roots-stack.js';
import { toRootHex } from '../../common/helpers/proofs.js';
import { type AppLogger } from '../../common/logger/app-logger.type.js';
import { PrometheusService } from '../../common/prometheus/index.js';
import { ProverService } from '../../common/prover/prover.service.js';
import { Consensus } from '../../common/providers/consensus/consensus.js';
import { type SupportedBlock, isGloasBlock } from '../../common/providers/consensus/forks.js';

@Injectable()
export class RootsProcessor {
  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) protected readonly logger: AppLogger,
    protected readonly prometheus: PrometheusService,
    protected readonly consensus: Consensus,
    protected readonly keysIndexer: KeysIndexer,
    protected readonly rootsStack: RootsStack,
    protected readonly prover: ProverService,
  ) {}

  public async processNext(blockRootToProcess: RootHex): Promise<void> {
    this.logger.log(`🛃 Root in processing [${blockRootToProcess}]`);
    const blockInfoToProcess = await this.consensus.getBlockInfo(blockRootToProcess);
    const rootSlot: RootSlot = {
      blockRoot: blockRootToProcess,
      slotNumber: blockInfoToProcess.slot,
    };
    await this.rootsStack.push(rootSlot); // in case of revert we should reprocess the root
    const indexerIsTrusted = this.keysIndexer.isTrustedForBlock(blockInfoToProcess);
    {
      await this.prover.handleSlashingsInBlock(blockInfoToProcess, this.keysIndexer.getKey);
      const withdrawalsBlock = await this.getWithdrawalsBlock(blockRootToProcess, blockInfoToProcess);
      if (withdrawalsBlock) {
        await this.prover.handleWithdrawalsInBlock(
          withdrawalsBlock.blockRoot,
          withdrawalsBlock.blockInfo,
          this.keysIndexer.getKey,
        );
      }
      if (await this.isFirstBlockInEpoch(blockInfoToProcess)) {
        await this.prover.handleBalanceChangesInBlock(blockRootToProcess, this.keysIndexer.getAllKeys);
        await this.prover.handleWithdrawnInBlock(blockRootToProcess, this.keysIndexer.getAllKeys);
      }
    }
    if (indexerIsTrusted) await this.rootsStack.purge(rootSlot);
    await this.rootsStack.setLastProcessed(rootSlot);
  }

  // A Gloas payload is confirmed by the next block's bid, so its withdrawals are handled one block later
  private async getWithdrawalsBlock(
    blockRoot: RootHex,
    blockInfo: SupportedBlock,
  ): Promise<{ blockRoot: RootHex; blockInfo: SupportedBlock } | undefined> {
    if (!isGloasBlock(blockInfo)) return { blockRoot, blockInfo };
    const parentRoot = toRootHex(blockInfo.parentRoot);
    const parentInfo = await this.consensus.getBlockInfo(parentRoot);
    if (!isGloasBlock(parentInfo)) return undefined;
    const parentPayloadConfirmed =
      toRootHex(blockInfo.body.signedExecutionPayloadBid.message.parentBlockHash) ===
      toRootHex(parentInfo.body.signedExecutionPayloadBid.message.blockHash);
    return parentPayloadConfirmed ? { blockRoot: parentRoot, blockInfo: parentInfo } : undefined;
  }

  private async isFirstBlockInEpoch(blockInfo: SupportedBlock): Promise<boolean> {
    const currentSlot = Number(blockInfo.slot);
    // The parent is the last processed root in the sequential walk, so reuse its slot instead of fetching its
    // header; fetch only when it isn't (cold start, stack replay, revert).
    const parentRoot = toRootHex(blockInfo.parentRoot);
    const lastProcessed = this.rootsStack.getLastProcessed();
    let parentSlot: number;
    if (lastProcessed && parentRoot === lastProcessed.blockRoot) {
      parentSlot = lastProcessed.slotNumber;
    } else {
      parentSlot = Number((await this.consensus.getBeaconHeader(parentRoot)).header.message.slot);
    }
    return this.consensus.slotToEpoch(parentSlot) < this.consensus.slotToEpoch(currentSlot);
  }
}
