import { WETH_BASE } from "../replay/clanker";
import { getAddress, keccak256, parseSignature, signatureToCompactSignature, toBytes, toHex, type Address, type Hex, type LocalAccount } from "viem";
import { canonicalJson } from "../allowlist/canonical";
import type { FundingEdge } from "../types";

/**
 * Instant launches: no registration and no allowlist. When a wallet asks for its limit (any time from deploy until
 * the window closes), the engine traces its funding (the same trace the allowlist builder and Kin Scan use), assigns
 * it to an entity, and signs a KinPermit valid until the window closes, which KinHook checks in the swap. A wallet
 * that has its permit can buy even if the engine goes offline later. Assignments are append-only and public, so every limit the engine
 * handed out can be audited against the chain (WindowBuy events carry the entity each buy was charged to).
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

export interface PermitAssignment {
  wallet: Address;
  entityId: Hex;
  tier: InstantTier;
  cap: string; // wei
  at: number;
  nonce: number;
  firstFundedAt?: number;
  /** Funding edges into the wallet (hop 1) and into its funders (hop 2), exchanges left out. */
  links: PermitLink[];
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
}

/**
 * The exact rule instant launches link by, published in each launch's policy file (whose hash is committed onchain).
 * An instant assignment is final (no dispute period), so a sender must be a material funder: sending someone dust
 * can't pull them into your entity. Totals are per sender, so splitting a payment into small transfers changes nothing.
 */
export const MIN_FUNDING_SHARE_PCT = 20;
export const MAJOR_FUNDING_SHARE_PCT = 50;
export const minFundingFor = (capWei: bigint) => capWei / 10n;
/** A wallet holding less than this has nothing to trace yet: any stray transfer would look like its funder. */
export const minBalanceFor = (capWei: bigint) => capWei / 100n;
export const INSTANT_METHOD =
  "instant links: a sender counts as a wallet's funder if, in total, it sent at least minFundingWei and " +
  `${MIN_FUNDING_SHARE_PCT}% of the wallet's money, or at least ${MAJOR_FUNDING_SHARE_PCT}% of it whatever the amount. ` +
  "The wallet's money is what it received within the trace, or its balance if that is larger; whatever it had itself " +
  "paid a sender is subtracted first. ETH and WETH count together; any other funding token counts on its own, from one " +
  "whole token up. Exchanges, bridges and services (contracts, or wallets with 10,000+ transactions) never count. The " +
  "same test applies to the funders' own funders (2 hops), against at least what the funder passed on. A wallet joins " +
  "the earliest entity that contains it, one of its funders within 2 hops, or a wallet with one of the same funders " +
  "within 2 hops. A wallet holding under 1% of the cap gets no limit until it is funded.";

export interface Candidate {
  wallet: Address;
  nonce: number;
  firstFundedAt?: number;
  edges: FundingEdge[];
  /** Payments from services: part of what was received, never a link. */
  serviceEdges?: FundingEdge[];
  /** The wallet's native balance now. Money the trace can't attribute still counts against a sender's share. */
  balance?: bigint;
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

interface FundingRules {
  excluded: Set<string>;
  minFundingWei: bigint;
  tokenFloors: Record<string, bigint>;
}

/** Senders that materially funded `to` (see INSTANT_METHOD), as a set of lower-cased addresses. */
function materialFunders(to: string, incoming: FundingEdge[], r: FundingRules, held: Record<string, bigint>, paidOut: FundingEdge[] = []) {
  const sent = new Map<string, bigint>(); // asset|sender -> total, net of what `to` had paid that sender
  for (const e of incoming) {
    const k = `${assetOf(e)}|${e.from.toLowerCase()}`;
    if (e.from.toLowerCase() !== to) sent.set(k, (sent.get(k) ?? 0n) + e.value);
  }
  for (const e of paidOut) {
    const k = `${assetOf(e)}|${e.to.toLowerCase()}`;
    const got = sent.get(k);
    if (got !== undefined) sent.set(k, got > e.value ? got - e.value : 0n);
  }
  const total = new Map<string, bigint>(); // asset -> total
  for (const [key, value] of sent) {
    const asset = key.split("|")[0]!;
    total.set(asset, (total.get(asset) ?? 0n) + value);
  }
  const out = new Set<string>();
  for (const [key, value] of sent) {
    const [asset, from] = key.split("|") as [string, string];
    if (r.excluded.has(from) || value === 0n) continue;
    const floor = r.tokenFloors[asset];
    if (asset !== "eth" && (floor === undefined || value < floor)) continue;
    const money = total.get(asset)! > (held[asset] ?? 0n) ? total.get(asset)! : held[asset]!;
    const share = (value * 100n) / money;
    const enough = asset !== "eth" || value >= r.minFundingWei;
    if (share >= BigInt(enough ? MIN_FUNDING_SHARE_PCT : MAJOR_FUNDING_SHARE_PCT)) out.add(from);
  }
  return out;
}

/** The funding edges that count for this wallet: from its material funders (hop 1), and from theirs (hop 2). */
export function countedFunding(
  c: Pick<Candidate, "wallet" | "edges" | "serviceEdges" | "balance" | "tokenFloors">,
  excluded: Set<string>,
  minFundingWei: bigint,
): PermitLink[] {
  const w = c.wallet.toLowerCase();
  const services = c.serviceEdges ?? [];
  const edges = [...c.edges, ...services];
  const rules: FundingRules = {
    excluded: new Set([...excluded, ...services.map((e) => e.from.toLowerCase())]),
    minFundingWei,
    tokenFloors: c.tokenFloors ?? {},
  };
  const into = (to: string, hop: 1 | 2) => edges.filter((e) => e.hop === hop && e.to.toLowerCase() === to);
  // What this wallet had paid its senders is netted off, so cycling its own ETH can't dilute its real funder's share.
  const paidOut = edges.filter((e) => e.hop === 2 && e.from.toLowerCase() === w);
  const funders = materialFunders(w, into(w, 1), rules, { eth: c.balance ?? 0n }, paidOut);
  const links = into(w, 1).filter((e) => funders.has(e.from.toLowerCase()));
  for (const f of funders) {
    // The funder had at least what it passed on, even if the trace shows less coming in.
    const passedOn: Record<string, bigint> = {};
    for (const e of into(w, 1)) if (e.from.toLowerCase() === f) passedOn[assetOf(e)] = (passedOn[assetOf(e)] ?? 0n) + e.value;
    const incoming = into(f, 2).filter((e) => e.from.toLowerCase() !== w);
    const grand = materialFunders(f, incoming, rules, passedOn);
    links.push(...incoming.filter((e) => grand.has(e.from.toLowerCase())));
  }
  return links.map(toLink);
}

/**
 * Assign one wallet, given every earlier assignment (in issue order). Rules, in order:
 *   1. Linked (INSTANT_METHOD): the wallet, or a material funder of it within 2 hops, already belongs to an entity (as
 *      a buyer or as a funder of a buyer). It joins the earliest such entity and gets that entity's cap: a cap is
 *      pinned onchain by an entity's first buy, so it can never change.
 *   2. Fresh: no meaningful history (nonce, or first funded too recently). One shared fresh pool for the launch.
 *   3. Aged and unlinked: its own entity and the normal cap. Its funders are remembered, so a later wallet with
 *      the same funder joins it.
 * Entities can't be merged after the fact: two entities that have both bought keep their own totals.
 */
export function assignInstant(slug: string, prior: PermitAssignment[], c: Candidate, t: InstantTiers, now: number, excluded: Set<string>) {
  const links = countedFunding(c, excluded, t.minFundingWei ?? minFundingFor(t.capWei));
  const mine = [c.wallet, ...links.map((l) => l.from)];
  for (const p of prior) {
    const theirs = new Set([p.wallet, ...p.links.map((l) => l.from)].map((x) => x.toLowerCase()));
    const via = mine.find((k) => theirs.has(k.toLowerCase()));
    if (via) {
      const tier: InstantTier = p.tier === "fresh" ? "fresh" : "linked";
      return { entityId: p.entityId, tier, cap: p.cap, links, via: getAddress(via) };
    }
  }

  const maxAge = t.freshMaxAgeHours * 3600;
  const young = maxAge > 0 && c.firstFundedAt !== undefined && now - c.firstFundedAt < maxAge;
  if (c.nonce <= t.freshMaxNonce || young) {
    return { entityId: instantFreshPoolId(slug), tier: "fresh" as InstantTier, cap: t.freshPoolCapWei.toString(), links };
  }
  return { entityId: instantSoloId(slug, c.wallet), tier: "aged" as InstantTier, cap: t.capWei.toString(), links };
}

/** The rules an instant launch runs by, published byte for byte; its keccak256 is committed onchain at deploy. */
export function instantPolicy(input: {
  slug: string;
  chainId: number;
  tiers: { capWei: string; freshPoolCapWei: string; freshMaxNonce: number; freshMaxAgeHours?: number; minFundingWei?: string };
  permitSigner: Address;
  method: Record<string, unknown>;
}) {
  const json = canonicalJson({
    schema: "kin-instant-policy/1",
    launch: { slug: input.slug, chainId: input.chainId },
    tiers: input.tiers,
    permitSigner: input.permitSigner,
    rules: [
      "No registration. A wallet's funding is traced when it asks for its limit, which it must sign for itself.",
      `A funder counts if in total it sent at least minFundingWei and ${MIN_FUNDING_SHARE_PCT}% of the wallet's money, or ${MAJOR_FUNDING_SHARE_PCT}% of it whatever the amount. Exchanges, bridges and services never count.`,
      "A wallet linked by such funding (2 hops) to an earlier buyer or its funders joins that entity and its cap.",
      "A fresh wallet (no history, or first funded within freshMaxAgeHours) joins the launch's shared fresh pool.",
      "Any other wallet is its own entity with the normal cap.",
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
    { name: "deadline", type: "uint64" },
  ],
} as const;

/** Sign a KinPermit; returns the router `proof` for instant launches: [deadline, r, yParityAndS]. */
export async function signPermit(
  signer: LocalAccount,
  p: { chainId: number; hook: Address; poolId: Hex; buyer: Address; entityId: Hex; entityCap: bigint; deadline: number },
): Promise<Hex[]> {
  const sig = await signer.signTypedData({
    domain: { name: "KinHook", version: "1", chainId: p.chainId, verifyingContract: p.hook },
    types: PERMIT_TYPES,
    primaryType: "KinPermit",
    message: { poolId: p.poolId, buyer: p.buyer, entityId: p.entityId, entityCap: p.entityCap, deadline: BigInt(p.deadline) },
  });
  const compact = signatureToCompactSignature(parseSignature(sig));
  return [toHex(BigInt(p.deadline), { size: 32 }), compact.r, compact.yParityAndS];
}
