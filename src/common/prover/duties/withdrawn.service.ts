import { Inject, Injectable } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

import { StakingModuleContract } from '../../contracts/staking-module-contract.service.js';
import { VerifierContract } from '../../contracts/verifier-contract.service.js';
import { toRootHex } from '../../helpers/proofs.js';
import { type AppLogger } from '../../logger/app-logger.type.js';
import { Consensus } from '../../providers/consensus/consensus.js';
import type { BlockHeaderResponse } from '../../providers/consensus/response.interface.js';
import { Execution } from '../../providers/execution/execution.js';
import { WorkersService } from '../../workers/workers.service.js';
import type { KeyInfo } from '../types.js';
import { getExecutionAnchor } from '../utils/execution-anchor.js';

export type InvolvedKeys = { [valIndex: string]: KeyInfo };

@Injectable()
export class WithdrawnService {
  // Reported withdrawn is monotonic on-chain, so a cached positive is never re-read.
  private readonly provenWithdrawn = new Set<string>();

  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) protected readonly logger: AppLogger,
    protected readonly workers: WorkersService,
    protected readonly consensus: Consensus,
    protected readonly stakingModule: StakingModuleContract,
    protected readonly verifier: VerifierContract,
    protected readonly execution: Execution,
  ) {}

  public async getUnprovenWithdrawn(blockHeader: BlockHeaderResponse, keys: InvolvedKeys): Promise<InvolvedKeys> {
    if (!Object.keys(keys).length) return {};
    const validators = await this.consensus.getValidatorsInfo(
      toRootHex(blockHeader.header.message.stateRoot),
      Object.keys(keys).map(Number),
    );
    const stateEpoch = BigInt(this.consensus.slotToEpoch(Number(blockHeader.header.message.slot)));
    const candidates = Object.entries(keys).filter(([valIndex]) => {
      const info = validators[Number(valIndex)];
      return info !== undefined && !info.slashed && info.withdrawableEpoch <= stateEpoch;
    });
    const toCheck = candidates.filter(([, keyInfo]) => !this.provenWithdrawn.has(keyInfo.pubKey));
    const unproven: InvolvedKeys = {};
    if (toCheck.length) {
      const blockNumber = await this.execution.getBlockNumber();
      await Promise.all(
        toCheck.map(([valIndex, keyInfo]) =>
          this.stakingModule.isWithdrawalProved(keyInfo, blockNumber).then((proved) => {
            if (proved) this.provenWithdrawn.add(keyInfo.pubKey);
            else unproven[valIndex] = keyInfo;
          }),
        ),
      );
    }
    const unprovenCount = Object.keys(unproven).length;
    if (!unprovenCount) {
      this.logger.log(
        `No withdrawn validators to prove (withdrawable: ${candidates.length}, already reported: ${candidates.length})`,
      );
      return {};
    }
    this.logger.warn(
      `🔍 Unproven withdrawn validators: ${unprovenCount} (withdrawable: ${candidates.length}, already reported: ${candidates.length - unprovenCount})`,
    );
    return unproven;
  }

  public async sendWithdrawnProofs(keys: InvolvedKeys): Promise<number> {
    if (!Object.keys(keys).length) return 0;
    const {
      header: finalizedHeader,
      state: finalizedState,
      timestamp,
    } = await getExecutionAnchor(this.execution, this.consensus);
    this.logger.log(`Building withdrawn proof payloads`);
    const payloads = await this.workers.getWithdrawnProofPayloads({
      currentHeader: finalizedHeader,
      rootsTimestamp: timestamp,
      state: finalizedState,
      keys,
      epoch: this.consensus.slotToEpoch(Number(finalizedHeader.header.message.slot)),
    });
    for (const payload of payloads) {
      this.logger.log(`📡 Sending withdrawn proof payload for validator index: ${payload.validator.index}`);
      await this.verifier.sendWithdrawnProof(payload);
    }
    return payloads.length;
  }
}
