import { toHex } from '../../helpers/proofs.js';
import { type SupportedBlock, isGloasBlock } from '../../providers/consensus/forks.js';
import { type Execution } from '../../providers/execution/execution.js';

// A Gloas block holds a bid, not a payload: the last payload it can rely on is the one the bid builds on.
export async function getExecutionBlockNumber(execution: Execution, block: SupportedBlock): Promise<bigint> {
  if (!isGloasBlock(block)) return BigInt(block.body.executionPayload.blockNumber);
  const parentBlock = await execution.client.getBlock({
    blockHash: toHex(block.body.signedExecutionPayloadBid.message.parentBlockHash),
  });
  return parentBlock.number;
}
