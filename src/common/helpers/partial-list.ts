import {
  BLOCK_SIZE,
  BranchNode,
  LeafNode,
  type Node,
  merkleizeBlocksBytes,
  zeroNode,
} from '@chainsafe/persistent-merkle-tree';
import {
  type ListBasicType,
  type ListCompositeType,
  ProgressiveListBasicType,
  ProgressiveListCompositeType,
} from '@chainsafe/ssz';

export const BYTES_PER_CHUNK = 32;
const PROGRESSIVE_SUBTREE_DEPTH_STEP = 2;

type ListType =
  ListBasicType<any> | ListCompositeType<any> | ProgressiveListBasicType<any> | ProgressiveListCompositeType<any>;

// Chunks the worker does not touch are kept only as roots of the largest subtrees without them
export function partialListNode(
  listType: ListType,
  chunks: Uint8Array,
  length: number,
  requested: number[],
  leaf: (i: number) => Node,
): Node {
  const count = chunks.length / BYTES_PER_CHUNK;
  const subtree = (depth: number, from: number, requested: number[]): Node => {
    const to = Math.min(from + 2 ** depth, count);
    if (from >= count) return zeroNode(depth);
    if (requested.length === 0)
      return LeafNode.fromRoot(subtreeRoot(chunks.subarray(from * BYTES_PER_CHUNK, to * BYTES_PER_CHUNK), depth));
    if (depth === 0) return leaf(from);
    const middle = from + 2 ** (depth - 1);
    const left = requested.filter((i) => i < middle);
    const right = requested.filter((i) => i >= middle);
    return new BranchNode(subtree(depth - 1, from, left), subtree(depth - 1, middle, right));
  };
  // A progressive list is a chain of subtrees, each four times the previous one
  const progressive = (depth: number, from: number, requested: number[]): Node => {
    if (from >= count) return zeroNode(0);
    const next = from + 2 ** depth;
    const inSubtree = requested.filter((i) => i < next);
    const rest = requested.filter((i) => i >= next);
    return new BranchNode(
      subtree(depth, from, inSubtree),
      progressive(depth + PROGRESSIVE_SUBTREE_DEPTH_STEP, next, rest),
    );
  };
  const chunksNode =
    listType instanceof ProgressiveListBasicType || listType instanceof ProgressiveListCompositeType
      ? progressive(0, 0, requested)
      : subtree(listType.chunkDepth, 0, requested);
  return listType.tree_setChunksNode(listType.defaultView().node, chunksNode, length);
}

function subtreeRoot(chunks: Uint8Array, depth: number): Uint8Array {
  // merkleizeBlocksBytes hashes in place and takes whole 64-byte blocks
  const blocks = new Uint8Array(Math.ceil(chunks.length / BLOCK_SIZE) * BLOCK_SIZE);
  blocks.set(chunks);
  const root = new Uint8Array(BYTES_PER_CHUNK);
  merkleizeBlocksBytes(blocks, 2 ** depth, root, 0);
  return root;
}
