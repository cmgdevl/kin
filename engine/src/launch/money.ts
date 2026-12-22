import type { Address, Hex } from "viem";
import type { Rpc } from "../data/rpc";
import { LaunchError } from "./errors";

/**
 * How long a wallet's ETH has been held. A limit of one's own is earned by money that was already there `settleHours`
 * ago, in the wallet itself or in the wallet that sent it: money straight out of an exchange, a bridge or a chain of
 * throwaway wallets can't be told apart from a bundler's, whatever route it took.
 */
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

const timeOf = async (rpc: Rpc, b: bigint) =>
  Number(BigInt((await rpc.call<{ timestamp: Hex }>("eth_getBlockByNumber", [hex(b), false])).timestamp));

/** The last block at or before unix time `ts` (null if the chain is younger). Interpolates, so ~4 calls on a steady chain. */
export async function blockAt(rpc: Rpc, head: bigint, ts: number): Promise<bigint | null> {
  let [lo, hi] = [0n, head];
  let [tLo, tHi] = await Promise.all([timeOf(rpc, lo), timeOf(rpc, hi)]);
  if (tLo > ts) return null;
  if (tHi <= ts) return head;
  // Invariant: time(lo) <= ts < time(hi).
  for (let i = 0; hi - lo > 1n; i++) {
    // Interpolate for the first steps, from the nearer (recent) end; then bisect, which always converges.
    let mid = (lo + hi) / 2n;
    if (i < 6) {
      const guess = hi - BigInt(Math.ceil((Number(hi - lo) * (tHi - ts)) / Math.max(1, tHi - tLo)));
      mid = guess <= lo ? lo + 1n : guess >= hi ? hi - 1n : guess;
    }
    const t = await timeOf(rpc, mid);
    if (t <= ts) [lo, tLo] = [mid, t];
    else [hi, tHi] = [mid, t];
  }
  return lo;
}

/** The three moments a balance is checked at: `hours` ago, and one and two thirds of the way to now. */
export async function settleBlocks(rpc: Rpc, head: bigint, headTime: number, hours: number): Promise<bigint[] | null> {
  const at = await Promise.all([1, 2 / 3, 1 / 3].map((f) => blockAt(rpc, head, Math.floor(headTime - hours * 3600 * f))));
  return at[0] === null ? null : (at as bigint[]);
}

/** The least `who` held across `blocks`: what was there throughout, not just passing through. */
export async function heldAt(rpc: Rpc, who: Address, blocks: bigint[]): Promise<bigint> {
  try {
    const all = await Promise.all(blocks.map(async (b) => BigInt(await rpc.call<Hex>("eth_getBalance", [who, hex(b)]))));
    return all.reduce((a, b) => (b < a ? b : a));
  } catch (e) {
    throw new LaunchError(`Kin can't check past balances right now (the launch RPC must serve archive state): ${(e as Error).message}`, 503);
  }
}
