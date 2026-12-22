import { WETH_BASE } from "../replay/clanker";
import { getAddress, keccak256, parseSignature, signatureToCompactSignature, toBytes, toHex, type Address, type Hex, type LocalAccount, type PublicClient } from "viem";
import { kinHookAbi } from "../abi/kin";
import { canonicalJson } from "../allowlist/canonical";
import type { FundingEdge } from "../types";

/**
 * Instant launches: no registration and no allowlist. When a wallet asks for its limit (any time from deploy until
 * the window closes), the engine traces its funding (the same trace the allowlist builder and Kin Scan use), assigns
 * it to an entity, and signs a KinPermit valid until the window closes, which KinHook checks in the swap. A wallet
 * that has its permit can buy even if the engine goes offline later. Assignments are append-only and public, so every limit the engine
 * handed out can be audited against the chain (WindowBuy events carry the entity each buy was charged to).
 *
 * A limit belongs to traced money, not to a wallet:
 *   - the permit's buyerCap is the money the engine traced, so money that arrives later can't be spent on it;
 *   - money that wasn't already held `settleHours` ago (by the wallet, or by the wallet that sent it) has no history to
 *     trace, so it earns no limit of its own and shares the new-wallet pool;
 *   - each wallet gets at most a tenth of that pool.
 */

export type InstantTier = "linked" | "aged" | "fresh";

export interface PermitLink {
  from: Address;
  to: Address;
  txHash: Hex;
  hop: 1 | 2;
  asset?: string;
  /** Amount (wei, or token base units with `asset`) and unix time of the transfer, when known. */
  value?: string;
  timestamp?: number;
}

/** Where a wallet's money came from: `bps` is the share of it that `address` sent (hop 1) or passed on through others (hop 2). */
export interface FundingSource {
  address: Address;
  hop: 1 | 2;
  bps: number;
  /** The amount behind that share in wei; absent for tokens other than ETH and WETH. */
  wei?: string;
}

export interface PermitAssignment {
  wallet: Address;
  entityId: Hex;
  tier: InstantTier;
  cap: string; // wei
  /** The most this wallet may spend in the window, in total (wei): the traced money behind its latest permit. */
  buyerCap?: string;
  /** Why a wallet with history is in the new-wallet pool: its money wasn't held long enough. */
  newMoney?: boolean;
  /** Unix time of the last re-check that raised buyerCap, if any. */
  updatedAt?: number;
  at: number;
  nonce: number;
  firstFundedAt?: number;
  /** Funding edges into the wallet (hop 1) and into its funders (hop 2), exchanges left out. */
  links: PermitLink[];
  /** The senders behind the wallet's money, with their shares; what later wallets are compared with. */
  sources?: FundingSource[];
  /** The earlier wallet or funder this wallet was linked through, when it joined an existing entity. */
  via?: Address;
}

export interface InstantTiers {
  capWei: bigint;
  freshPoolCapWei: bigint;
  freshMaxNonce: number;
  freshMaxAgeHours: number;
  /** Smallest total (native ETH) one sender must have sent for it to count as a funder (default: capWei / 10). */
  minFundingWei?: bigint;
  /** Money earns its own limit only if it was held this long (see money.ts). 0 or absent turns the rule off. */
  settleHours?: number;
}

/**
 * The exact rule instant launches link by, published in each launch's policy file (whose hash is committed onchain).
 * An instant assignment is final (no dispute period), so a link needs a real share of the wallet's money: sending someone
 * dust can't pull them into your entity. Shares add up across senders and transfers, so splitting a payment hides nothing.
 */
export const MIN_FUNDING_SHARE_PCT = 20;
export const MAJOR_FUNDING_SHARE_PCT = 50;
/** One wallet's part of the new-wallet pool: no one can empty it with a wallet or two. Never above the normal cap. */
export const POOL_WALLETS = 10n;
export const poolWalletCap = (t: { capWei: bigint; freshPoolCapWei: bigint }) => {
  const part = t.freshPoolCapWei / POOL_WALLETS;
  return part < t.capWei ? part : t.capWei;
};
export const minFundingFor = (capWei: bigint) => capWei / 10n;
/** A wallet holding less than this has nothing to trace yet: any stray transfer would look like its funder. */
export const minBalanceFor = (capWei: bigint) => capWei / 100n;
export const INSTANT_METHOD =
  "instant links: each sender within 2 hops gets the share of the wallet's money it sent, directly or through others. The " +
  "wallet's money is its balance when it asks; what it had itself paid a sender is subtracted first. ETH and WETH count " +
  "together; any other funding token counts on its own, from one whole token up. Exchanges, bridges and services " +
  "(contracts, or wallets with 10,000+ transactions) never count. Two wallets are linked if the same senders are behind " +
  `at least ${MIN_FUNDING_SHARE_PCT}% of both wallets' money and that part is at least minFundingWei, or behind at least ` +
  `${MAJOR_FUNDING_SHARE_PCT}% of both whatever the amount; the same test applies to a wallet that funded the other. A ` +
  "linked wallet joins the earliest entity it is linked to. A wallet holding under 1% of the cap gets no limit until it is funded.";

export interface Candidate {
  wallet: Address;
  nonce: number;
  firstFundedAt?: number;
  edges: FundingEdge[];
  /** Payments from services: part of what was received, never a link. */
  serviceEdges?: FundingEdge[];
  /** The wallet's native balance now. Money the trace can't attribute still counts against a sender's share. */
  balance?: bigint;
  /** What it already spent in this window: still part of the money its senders' shares are measured against. */
  spent?: bigint;
  /** How much of the balance was held long enough to earn its own limit (settledMoney); needed when settleHours > 0. */
  settled?: bigint;
  /** Smallest total that counts, per funding token (lower-case address) other than WETH; a token without one never links. */
  tokenFloors?: Record<string, bigint>;
}

export const instantFreshPoolId = (slug: string): Hex => keccak256(toBytes(`kin:instant:${slug}:fresh-pool`));
export const instantSoloId = (slug: string, w: Address): Hex => keccak256(toBytes(`kin:instant:${slug}:${w.toLowerCase()}`));

const toLink = (e: FundingEdge): PermitLink => ({
  from: getAddress(e.from),
  to: getAddress(e.to),
  txHash: e.txHash,
  hop: e.hop as 1 | 2,
  ...(e.asset ? { asset: e.asset } : {}),
  value: e.value.toString(),
  timestamp: e.timestamp,
});

/** ETH and WETH are the same money; every other token stands alone. */
const assetOf = (e: FundingEdge) => {
  const a = e.asset?.toLowerCase();
  return !a || a === WETH_BASE.toLowerCase() ? "eth" : a;
};


/** What each address sent `to`, per asset, net of what `to` had paid it: "asset|sender" -> total. */
function netReceived(to: string, incoming: FundingEdge[], paidOut: FundingEdge[] = []) {
  const sent = new Map<string, bigint>();
  for (const e of incoming) {
    const k = `${assetOf(e)}|${e.from.toLowerCase()}`;
    if (e.from.toLowerCase() !== to) sent.set(k, (sent.get(k) ?? 0n) + e.value);
  }
  for (const e of paidOut) {
    const k = `${assetOf(e)}|${e.to.toLowerCase()}`;
    const got = sent.get(k);
    if (got !== undefined) sent.set(k, got > e.value ? got - e.value : 0n);
  }
  return sent;
}
const sumOf = (sent: Map<string, bigint>, asset: string) => {
  let t = 0n;
  for (const [k, v] of sent) if (k.startsWith(`${asset}|`)) t += v;
  return t;
};
const bpsOf = (part: bigint, whole: bigint) => (whole <= 0n ? 0 : part >= whole ? 10_000 : Number((part * 10_000n) / whole));

/**
 * Who is behind this wallet's money (see INSTANT_METHOD), and the transfers that show it. Hop 1: each sender's share of the
 * money. Hop 2: each source's share of every sender, times that sender's share, added up, so routing one payment
 * through many wallets gives the same answer as sending it directly. Shares under 1% are left out.
 */
export function fundingSources(
  c: Pick<Candidate, "wallet" | "edges" | "serviceEdges" | "balance" | "spent" | "tokenFloors">,
  excluded: Set<string>,
): { sources: FundingSource[]; links: PermitLink[] } {
  const w = c.wallet.toLowerCase();
  const services = c.serviceEdges ?? [];
  const edges = [...c.edges, ...services];
  const skip = new Set([...excluded, ...services.map((e) => e.from.toLowerCase())]);
  const into = (to: string, hop: 1 | 2) => edges.filter((e) => e.hop === hop && e.to.toLowerCase() === to);
  // What this wallet had paid its senders is netted off, so cycling its own ETH can't hide its real funder.
  const got = netReceived(w, into(w, 1), edges.filter((e) => e.hop === 2 && e.from.toLowerCase() === w));
  const found = new Map<string, { address: string; hop: 1 | 2; bps: number; wei?: bigint }>();
  const add = (address: string, hop: 1 | 2, asset: string, bps: number, wei: bigint) => {
    if (skip.has(address) || address === w) return;
    const k = `${hop}|${address}|${asset}`;
    const cur = found.get(k) ?? { address, hop, bps: 0, ...(asset === "eth" ? { wei: 0n } : {}) };
    cur.bps = Math.min(10_000, cur.bps + bps);
    if (cur.wei !== undefined) cur.wei += wei;
    found.set(k, cur);
  };
  for (const [key, value] of got) {
    const [asset, f] = key.split("|") as [string, string];
    const floor = c.tokenFloors?.[asset];
    if (value === 0n || (asset !== "eth" && (floor === undefined || value < floor))) continue;
    const money = asset === "eth" && c.balance !== undefined ? c.balance + (c.spent ?? 0n) : sumOf(got, asset);
    const share = bpsOf(value, money);
    add(f, 1, asset, share, value);
    if (skip.has(f)) continue;
    const theirs = netReceived(f, into(f, 2).filter((e) => e.from.toLowerCase() !== w));
    for (const [k2, v2] of theirs) {
      const [a2, g] = k2.split("|") as [string, string];
      if (a2 !== asset || v2 === 0n) continue;
      // The sender had at least what it passed on, even if the trace shows less coming in.
      const total = sumOf(theirs, a2);
      const part = bpsOf(v2, total > value ? total : value);
      add(g, 2, asset, Math.floor((share * part) / 10_000), (value * BigInt(part)) / 10_000n);
    }
  }
  const sources = [...found.values()]
    .filter((x) => x.bps >= 100)
    .sort((a, b) => b.bps - a.bps)
    .map((x) => ({ address: getAddress(x.address), hop: x.hop, bps: x.bps, ...(x.wei !== undefined ? { wei: x.wei.toString() } : {}) }));
  const from = (hop: 1 | 2) => new Set(sources.filter((x) => x.hop === hop).map((x) => x.address.toLowerCase()));
  const [h1, h2] = [from(1), from(2)];
  // A source two hops back is shown with the senders it paid, even when each of them passed on very little.
  const paidBySource = new Set(edges.filter((e) => e.hop === 2 && h2.has(e.from.toLowerCase())).map((e) => e.to.toLowerCase()));
  const links = edges.filter((e) =>
    e.hop === 1
      ? e.to.toLowerCase() === w && !skip.has(e.from.toLowerCase()) && (h1.has(e.from.toLowerCase()) || paidBySource.has(e.from.toLowerCase()))
      : h2.has(e.from.toLowerCase()),
  );
  return { sources, links: links.map(toLink) };
}

/** How `mine` and an earlier wallet's money overlap: the largest linking share, and the address it runs through. */
function linkedThrough(wallet: Address, mine: FundingSource[], p: PermitAssignment, minFundingWei: bigint): string | null {
  const enough = (bps: number, wei: bigint | null) =>
    bps >= MAJOR_FUNDING_SHARE_PCT * 100 || (bps >= MIN_FUNDING_SHARE_PCT * 100 && (wei === null || wei >= minFundingWei));
  const w = wallet.toLowerCase();
  const pw = p.wallet.toLowerCase();
  const theirs = p.sources ?? [];
  // One wallet funded the other.
  for (const x of mine) if (x.address.toLowerCase() === pw && enough(x.bps, x.wei === undefined ? null : BigInt(x.wei))) return x.address;
  for (const x of theirs) if (x.address.toLowerCase() === w && enough(x.bps, x.wei === undefined ? null : BigInt(x.wei))) return wallet;
  // The same senders are behind both. Each hop is added up on its own: the same money shows once per hop.
  for (const hop of [1, 2] as const) {
    let [bps, wei, tokens, top, via] = [0, 0n, false, 0, ""];
    for (const x of mine.filter((y) => y.hop === hop)) {
      const same = theirs.filter((y) => y.address === x.address).map((y) => y.bps);
      if (same.length === 0) continue;
      const shared = Math.min(x.bps, Math.max(...same));
      bps += shared;
      if (x.wei === undefined) tokens = true;
      else wei += (BigInt(x.wei) * BigInt(shared)) / BigInt(x.bps);
      if (shared > top) [top, via] = [shared, x.address];
    }
    if (via && enough(bps, tokens ? null : wei)) return via;
  }
  return null;
}

export type NewAssignment = Pick<PermitAssignment, "entityId" | "tier" | "cap" | "links" | "sources" | "via" | "newMoney">;

/**
 * Assign one wallet, given every earlier assignment (in issue order). Rules, in order:
 *   1. Linked (INSTANT_METHOD): it joins the earliest entity it is linked to and gets that entity's cap: a cap is
 *      pinned onchain by an entity's first buy, so it can never change.
 *   2. New: a wallet with no meaningful history (nonce, or first funded too recently), or whose money wasn't held for
 *      settleHours. One shared pool for the launch.
 *   3. Aged and unlinked: its own entity and the normal cap, for the money that was held long enough.
 * An assignment never changes: a permit already signed stays usable, so moving a wallet would give it two limits.
 */
export function assignInstant(slug: string, prior: PermitAssignment[], c: Candidate, t: InstantTiers, now: number, excluded: Set<string>): NewAssignment {
  const { sources, links } = fundingSources(c, excluded);
  const minFunding = t.minFundingWei ?? minFundingFor(t.capWei);
  for (const p of prior) {
    const via = linkedThrough(c.wallet, sources, p, minFunding);
    if (via) {
      const tier: InstantTier = p.tier === "fresh" ? "fresh" : "linked";
      return { entityId: p.entityId, tier, cap: p.cap, links, sources, via: getAddress(via) };
    }
  }

  const pool = { entityId: instantFreshPoolId(slug), tier: "fresh" as InstantTier, cap: t.freshPoolCapWei.toString(), links, sources };
  const maxAge = t.freshMaxAgeHours * 3600;
  const young = maxAge > 0 && c.firstFundedAt !== undefined && now - c.firstFundedAt < maxAge;
  if (c.nonce <= t.freshMaxNonce || young) return pool;
  // Its own limit covers settled money only; the pool is the better deal for a wallet with less of it than a pool share.
  if (t.settleHours) {
    const inPool = min(poolWalletCap(t), c.balance ?? t.capWei);
    if ((c.settled ?? 0n) < inPool) return { ...pool, newMoney: true };
  }
  return { entityId: instantSoloId(slug, c.wallet), tier: "aged" as InstantTier, cap: t.capWei.toString(), links, sources };
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** The most a wallet may spend in the window, in total: what it already spent plus the traced money it holds, within its limit. */
export function buyerCapFor(slug: string, a: { entityId: Hex; tier: InstantTier; cap: string }, c: Candidate, t: InstantTiers): bigint {
  const spent = c.spent ?? 0n;
  const inPool = a.entityId === instantFreshPoolId(slug);
  const ceiling = min(BigInt(a.cap), inPool ? poolWalletCap(t) : t.capWei);
  const money = !inPool && t.settleHours ? (c.settled ?? 0n) : (c.balance ?? ceiling);
  return min(ceiling, spent + money);
}

/** The rules an instant launch runs by, published byte for byte; its keccak256 is committed onchain at deploy. */
export function instantPolicy(input: {
  slug: string;
  chainId: number;
  tiers: { capWei: string; freshPoolCapWei: string; freshMaxNonce: number; freshMaxAgeHours?: number; minFundingWei?: string; settleHours?: number; poolWalletCapWei?: string };
  permitSigner: Address;
  method: Record<string, unknown>;
}) {
  const json = canonicalJson({
    schema: "kin-instant-policy/2",
    launch: { slug: input.slug, chainId: input.chainId },
    tiers: input.tiers,
    permitSigner: input.permitSigner,
    rules: [
      "No registration. A wallet's funding is traced when it asks for its limit, which it must sign for itself.",
      "A permit covers the money Kin traced: entityCap is the group's shared limit, buyerCap is what this wallet may spend. Money that arrives later needs a new permit, and so a new trace.",
      `A wallet whose money came from the same senders (within 2 hops) as at least ${MIN_FUNDING_SHARE_PCT}% of an earlier wallet's money, or that funded one or was funded by one, joins that wallet's entity and its cap. Exchanges, bridges and services never count.`,
      "A new wallet (no history, or first funded within freshMaxAgeHours) joins the launch's shared new-wallet pool. So does a wallet whose money wasn't already held settleHours ago, by itself or by the linked wallet that sent it. Each wallet may spend at most poolWalletCapWei of the pool.",
      "Any other wallet is its own entity with the normal cap, for the money it held long enough.",
      "An assignment never changes. A wallet can ask again after adding money: its buyerCap rises only if the new trace puts it in the same entity.",
      "Every assignment is public at /launches/<slug>/permits; each window buy's entity is in KinHook's WindowBuy event.",
    ],
    method: input.method,
  });
  return { json, hash: keccak256(toBytes(json)) };
}

export const PERMIT_TYPES = {
  KinPermit: [
    { name: "poolId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "entityId", type: "bytes32" },
    { name: "entityCap", type: "uint256" },
    { name: "buyerCap", type: "uint256" },
    { name: "deadline", type: "uint64" },
  ],
} as const;

/** The hook's PERMIT_TYPEHASH for the fields above. */
export const PERMIT_TYPEHASH = keccak256(toBytes(`KinPermit(${PERMIT_TYPES.KinPermit.map((f) => `${f.type} ${f.name}`).join(",")})`));

/** A hook deployed before buyerCap existed rejects every permit this engine signs: say so before launching on it. */
export async function assertPermitFormat(pub: Pick<PublicClient, "readContract">, hook: Address) {
  const got = await pub.readContract({ address: hook, abi: kinHookAbi, functionName: "PERMIT_TYPEHASH" });
  if (got.toLowerCase() !== PERMIT_TYPEHASH) throw new Error(`KinHook at ${hook} uses another permit format: deploy the current contracts first`);
}

/** Sign a KinPermit; returns the router `proof` for instant launches: [deadline, buyerCap, r, yParityAndS]. */
export async function signPermit(
  signer: LocalAccount,
  p: { chainId: number; hook: Address; poolId: Hex; buyer: Address; entityId: Hex; entityCap: bigint; buyerCap: bigint; deadline: number },
): Promise<Hex[]> {
  const sig = await signer.signTypedData({
    domain: { name: "KinHook", version: "1", chainId: p.chainId, verifyingContract: p.hook },
    types: PERMIT_TYPES,
    primaryType: "KinPermit",
    message: { poolId: p.poolId, buyer: p.buyer, entityId: p.entityId, entityCap: p.entityCap, buyerCap: p.buyerCap, deadline: BigInt(p.deadline) },
  });
  const compact = signatureToCompactSignature(parseSignature(sig));
  return [toHex(BigInt(p.deadline), { size: 32 }), toHex(p.buyerCap, { size: 32 }), compact.r, compact.yParityAndS];
}
