import { decodeFunctionResult, encodeFunctionData, formatEther, getAddress, isAddress, type Address, type Hex, type LocalAccount } from "viem";
import { kinHookAbi } from "../abi/kin";
import { buildAllowlist, type AllowlistEntry } from "../allowlist/build";
import { CLUSTER_METHOD, clusterByFunding } from "../cluster/cluster";
import { traceFunding } from "../cluster/funding";
import type { HistoryProvider } from "../data/history";
import { hex, Rpc } from "../data/rpc";
import { measureBlockTime } from "../scan/earlyBuyers";
import type { WalletProfile } from "../types";
import { LaunchError } from "./errors";
import { heldAt, settleBlocks } from "./money";
import { assignInstant, buyerCapFor, fundingSources, INSTANT_METHOD, instantPolicy, minBalanceFor, minFundingFor, poolWalletCap, signPermit, type Candidate, type InstantTiers, type PermitAssignment } from "./instant";
import { disputeMessage, registrationMessage, permitMessage } from "./registration";
import type { Dispute, LaunchRecord, LaunchStore } from "./store";
import { BaseVerifyError, type BaseVerifyClient, type VerifyOutcome } from "../verify/baseVerify";

export { LaunchError };

export interface LaunchDeps {
  store: LaunchStore;
  /** Signature check (runtime.ts: EOA signatures only, unless smart wallets are explicitly allowed). */
  verify: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  /** Chain access for allowlist builds (nonces, funding history). */
  rpc: () => Rpc;
  history: (rpc: Rpc) => HistoryProvider;
  excluded: Set<string>;
  exclusionsSource: Record<string, unknown>;
  /** Funding lookback before the snapshot; 0 = each wallet's whole history. */
  fundingWindowHours: number;
  /** ERC-20s whose wallet-to-wallet transfers count as funding links. */
  fundingTokens?: Address[];
  now?: () => number;
  /** Base Verify client; null when BASE_VERIFY_SECRET_KEY isn't set (the verified tier is then off). */
  baseVerify?: BaseVerifyClient | null;
  /** Signs buy permits for instant launches (PERMIT_SIGNER_KEY); must be the hook's permitSigner. */
  permitSigner?: LocalAccount | null;
}

export interface CreateLaunchInput {
  slug: string;
  chainId: number;
  name: string;
  symbol: string;
  registrationClosesAt: number;
  tiers: LaunchRecord["tiers"];
  window: LaunchRecord["window"];
  minBalanceWei?: string;
  mode?: LaunchRecord["mode"];
  demo?: boolean;
  public?: boolean;
  creator?: Address;
}

export class LaunchService {
  private readonly rootCache = new Map<string, { at: number; root: Hex; final: boolean }>();
  constructor(private readonly d: LaunchDeps) {}
  private now() {
    return this.d.now ? this.d.now() : Math.floor(Date.now() / 1000);
  }

  get(slug: string): LaunchRecord {
    const rec = this.d.store.get(slug);
    if (!rec) throw new LaunchError("launch not found", 404);
    return rec;
  }

  create(input: CreateLaunchInput): LaunchRecord {
    for (const k of ["capWei", "freshPoolCapWei", "verifiedCapWei"] as const) BigInt(input.tiers[k]);
    if (input.minBalanceWei !== undefined) BigInt(input.minBalanceWei);
    const rec: LaunchRecord = {
      ...input,
      createdAt: this.now(),
      registrations: [],
      verifications: [],
      disputes: [],
      overrides: [],
      allowlist: null,
      onchain: null,
      ...(input.mode === "instant" ? { permits: [] } : {}),
    };
    if (!this.d.store.create(rec)) throw new LaunchError("launch already exists", 409);
    return rec;
  }

  /** Locked read-modify-write of one launch (see LaunchStore.update); LaunchErrors thrown by `fn` save nothing. */
  private update<T>(slug: string, fn: (rec: LaunchRecord) => T): T {
    this.get(slug);
    return this.d.store.update(slug, fn);
  }

  private registrationOpen(rec: LaunchRecord) {
    return this.now() < rec.registrationClosesAt;
  }

  async register(slug: string, walletIn: string, signature: Hex) {
    const rec = this.get(slug);
    if (rec.mode === "instant") throw new LaunchError("instant launches have no registration: connect and buy in the window");
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const wallet = getAddress(walletIn);
    if (!this.registrationOpen(rec)) throw new LaunchError("registration is closed");
    const existing = rec.registrations.find((r) => r.wallet === wallet);
    if (existing) return { wallet, registeredAt: existing.at, alreadyRegistered: true };
    const ok = await this.d.verify(wallet, registrationMessage(slug, wallet, rec.chainId), signature);
    if (!ok) throw new LaunchError("signature does not match wallet (smart-contract wallets can't register: sign with an EOA)", 401);
    if (rec.minBalanceWei && BigInt(rec.minBalanceWei) > 0n) {
      const bal = BigInt(await this.d.rpc().call<Hex>("eth_getBalance", [wallet, "latest"]));
      if (bal < BigInt(rec.minBalanceWei)) {
        throw new LaunchError(`this wallet needs at least ${rec.minBalanceWei} wei on chain ${rec.chainId} to register`, 403);
      }
    }
    // Re-checked under the lock: registration may have closed, or this wallet registered, meanwhile.
    return this.update(slug, (cur) => {
      if (!this.registrationOpen(cur)) throw new LaunchError("registration is closed");
      const again = cur.registrations.find((r) => r.wallet === wallet);
      if (again) return { wallet, registeredAt: again.at, alreadyRegistered: true };
      const at = this.now();
      cur.registrations.push({ wallet, signature, at });
      return { wallet, registeredAt: at, alreadyRegistered: false };
    });
  }

  /**
   * Registrations → nonces + funding trace → clusters (with dispute overrides) → tiers → root + evidence.
   * Building closes registration first, so nobody is told "registered" for an allowlist they can't be on.
   */
  async build(slug: string) {
    if (this.get(slug).mode === "instant") throw new LaunchError("instant launches have no allowlist to build");
    const rec = this.update(slug, (cur) => {
      if (cur.onchain && this.now() >= cur.onchain.windowStart) throw new LaunchError("window has started; allowlist is frozen");
      if (cur.registrations.length === 0) throw new LaunchError("no registrations");
      cur.registrationClosesAt = Math.min(cur.registrationClosesAt, this.now());
      return cur;
    });
    const rpc = this.d.rpc();
    const history = this.d.history(rpc);
    const snapshot = BigInt(await rpc.call<Hex>("eth_blockNumber", []));
    const snapshotTs = Number(
      BigInt((await rpc.call<{ timestamp: Hex }>("eth_getBlockByNumber", [hex(snapshot), false])).timestamp),
    );
    const blockTime = await measureBlockTime(rpc, snapshot);
    const windowBlocks =
      blockTime > 0 && this.d.fundingWindowHours > 0
        ? BigInt(Math.ceil((this.d.fundingWindowHours * 3600) / blockTime))
        : snapshot;
    const wallets = rec.registrations.map((r) => r.wallet);

    const verifiedSet = new Set((rec.verifications ?? []).map((v) => v.wallet));
    const fundingTokens = this.d.fundingTokens ?? [];
    const traced = await traceFunding(
      history,
      wallets.map((wallet) => ({ wallet, beforeBlock: snapshot })),
      { windowBlocks, excluded: this.d.excluded, maxHops: 2, fundingTokens, rpc },
    );
    const profiles: WalletProfile[] = await Promise.all(
      wallets.map(async (wallet) => ({
        wallet,
        nonce: Number(BigInt(await rpc.call<Hex>("eth_getTransactionCount", [wallet, hex(snapshot)]))),
        firstFundedAt: traced.firstFundedAt.get(wallet.toLowerCase()),
        verified: verifiedSet.has(wallet),
      })),
    );
    // Accepted "unlink" disputes: the wallet's own funding edges no longer count, in either direction.
    const unlinked = new Set(rec.overrides.filter((o) => o.action === "unlink").map((o) => o.wallet.toLowerCase()));
    const edges = traced.edges.filter((e) => !unlinked.has(e.to.toLowerCase()) && !unlinked.has(e.from.toLowerCase()));
    const clusters = clusterByFunding(wallets, edges, { maxHops: 2, excluded: this.d.excluded });

    const out = buildAllowlist({
      launch: { chainId: rec.chainId, launchId: slug, snapshotBlock: snapshot.toString(), snapshotTimestamp: snapshotTs },
      tiers: {
        capWei: BigInt(rec.tiers.capWei),
        freshPoolCapWei: BigInt(rec.tiers.freshPoolCapWei),
        verifiedCapWei: BigInt(rec.tiers.verifiedCapWei),
        freshMaxNonce: rec.tiers.freshMaxNonce,
        freshMaxAgeHours: rec.tiers.freshMaxAgeHours ?? 0,
      },
      wallets: profiles,
      clusters,
      method: {
        heuristic: `${CLUSTER_METHOD}; funding (native ETH, or a funding token sent by a wallet) traced within 2 hops before the snapshot`,
        fundingWindowHours: this.d.fundingWindowHours === 0 ? "whole history" : this.d.fundingWindowHours,
        fundingTokens,
        measuredBlockTimeSec: blockTime,
        historyProvider: history.name,
        exclusions: this.d.exclusionsSource,
        overrides: rec.overrides,
        disputes: rec.disputes.map((x) => ({ id: x.id, wallet: x.wallet, status: x.status, resolution: x.resolution })),
      },
    });
    // Saved under the lock, with the record as it is now: anything that changed during the build is kept.
    return this.update(slug, (cur) => {
      if (cur.onchain && this.now() >= cur.onchain.windowStart) throw new LaunchError("window has started; allowlist is frozen");
      const version = (cur.allowlist?.version ?? 0) + 1;
      this.d.store.saveVersion(slug, version, out.entries, out.evidenceJson);
      cur.versions = [...(cur.versions ?? []), { version, root: out.root }];
      cur.allowlist = {
        version,
        root: out.root,
        evidenceHash: out.evidenceHash,
        stats: out.stats,
        builtAt: this.now(),
        snapshotBlock: snapshot.toString(),
      };
      return cur.allowlist;
    });
  }

  /** The root actually onchain (cached briefly; for good once the window has started and the root is frozen). */
  private async onchainRoot(rec: LaunchRecord): Promise<Hex> {
    const o = rec.onchain!;
    const hit = this.rootCache.get(rec.slug);
    if (hit && (hit.final || Date.now() - hit.at < 10_000)) return hit.root;
    const data = await this.d.rpc().call<Hex>("eth_call", [
      { to: o.key.hooks, data: encodeFunctionData({ abi: kinHookAbi, functionName: "getLaunch", args: [o.poolId] }) },
      "latest",
    ]);
    const l = decodeFunctionResult({ abi: kinHookAbi, functionName: "getLaunch", data }) as { root: Hex; windowStart: bigint };
    this.rootCache.set(rec.slug, { at: Date.now(), root: l.root, final: this.now() >= Number(l.windowStart) });
    return l.root;
  }

  /**
   * The version whose root is onchain, read from the hook rather than trusted from this server's own record (a
   * root changed outside the admin CLI, or a failed save, would otherwise serve proofs for the wrong root).
   */
  private async liveVersion(rec: LaunchRecord): Promise<number> {
    if (!rec.allowlist) throw new LaunchError("allowlist not built yet", 404);
    if (!rec.onchain) return rec.allowlist.version;
    const root = (await this.onchainRoot(rec)).toLowerCase();
    const versions = rec.versions ?? [{ version: rec.onchain.rootVersion, root: rec.allowlist.root }];
    const match = [...versions].reverse().find((v) => v.root.toLowerCase() === root);
    if (!match) throw new LaunchError("the onchain root matches no allowlist version this server built", 409);
    return match.version;
  }

  async entries(slug: string): Promise<AllowlistEntry[]> {
    const rec = this.get(slug);
    return this.d.store.entries(slug, await this.liveVersion(rec));
  }

  async evidence(slug: string, version?: number): Promise<string> {
    const rec = this.get(slug);
    if (rec.mode === "instant") {
      if (!rec.instant) throw new LaunchError("not deployed yet", 404);
      return rec.instant.policyJson;
    }
    return this.d.store.evidence(slug, version ?? (await this.liveVersion(rec)));
  }

  async proof(slug: string, walletIn: string): Promise<AllowlistEntry> {
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const w = getAddress(walletIn);
    const e = (await this.entries(slug)).find((x) => x.wallet === w);
    if (!e) throw new LaunchError("wallet is not on the allowlist", 404);
    return e;
  }

  private verifier() {
    if (!this.d.baseVerify) throw new LaunchError("Base Verify isn't enabled on this server", 503);
    return this.d.baseVerify;
  }

  /** The SIWE message a registered wallet signs to verify with Base Verify (while registration is open). */
  verifyMessage(slug: string, walletIn: string) {
    const rec = this.get(slug);
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const wallet = getAddress(walletIn);
    if (!this.registrationOpen(rec)) throw new LaunchError("registration is closed");
    if (!rec.registrations.some((r) => r.wallet === wallet)) throw new LaunchError("register this wallet first");
    return this.verifier().issueMessage(slug, wallet);
  }

  /**
   * Check a signed verification message with Base Verify. One verified account can verify one wallet per
   * launch: a second wallet behind the same account is refused.
   */
  async submitVerification(slug: string, walletIn: string, nonce: string, signature: Hex) {
    const rec = this.get(slug);
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const wallet = getAddress(walletIn);
    if (!this.registrationOpen(rec)) throw new LaunchError("registration is closed");
    if (!rec.registrations.some((r) => r.wallet === wallet)) throw new LaunchError("register this wallet first");
    let outcome: VerifyOutcome;
    try {
      outcome = await this.verifier().verify(slug, wallet, nonce, signature);
    } catch (e) {
      if (e instanceof BaseVerifyError) throw new LaunchError(e.message, e.status);
      throw e;
    }
    if (outcome.kind !== "verified") return outcome;
    const tokenHash = outcome.tokenHash;
    return this.update(slug, (cur) => {
      // Under the lock: registration may have closed (an allowlist build started) meanwhile.
      if (!this.registrationOpen(cur)) throw new LaunchError("registration is closed");
      const list = cur.verifications ?? [];
      const sameAccount = list.find((v) => v.tokenHash === tokenHash);
      if (sameAccount && sameAccount.wallet !== wallet) {
        throw new LaunchError("this verified account already verified another wallet for this launch", 409);
      }
      if (!sameAccount) {
        list.push({ wallet, tokenHash, at: this.now() });
        cur.verifications = list;
      }
      return { kind: "verified" as const };
    });
  }

  // ---------------------------------------------------------------- instant launches

  /** The policy file an instant launch commits onchain (keccak256 = evidenceHash). */
  instantPolicyFor(rec: LaunchRecord) {
    if (!this.d.permitSigner) throw new LaunchError("PERMIT_SIGNER_KEY is not set on this server", 503);
    return instantPolicy({
      slug: rec.slug,
      chainId: rec.chainId,
      tiers: {
        capWei: rec.tiers.capWei,
        freshPoolCapWei: rec.tiers.freshPoolCapWei,
        freshMaxNonce: rec.tiers.freshMaxNonce,
        freshMaxAgeHours: rec.tiers.freshMaxAgeHours ?? 0,
        minFundingWei: minFundingFor(BigInt(rec.tiers.capWei)).toString(),
        settleHours: rec.tiers.settleHours ?? 0,
        poolWalletCapWei: poolWalletCap(tiersOf(rec)).toString(),
      },
      permitSigner: this.d.permitSigner.address,
      method: {
        heuristic: `${INSTANT_METHOD} Funding (native ETH, or a funding token sent by a wallet) is traced within 2 hops when the wallet asks for its limit.`,
        fundingWindowHours: this.d.fundingWindowHours === 0 ? "whole history" : this.d.fundingWindowHours,
        fundingTokens: this.d.fundingTokens ?? [],
        exclusions: this.d.exclusionsSource,
      },
    });
  }

  setInstantPolicy(slug: string, policyJson: string, evidenceHash: Hex) {
    return this.update(slug, (rec) => {
      rec.instant = { policyJson, evidenceHash };
      return rec;
    });
  }

  /**
   * Instant launches: trace the wallet's money now, assign its entity, and sign a KinPermit the hook accepts until
   * `deadline`. The permit covers the traced money only (buyerCap). A wallet keeps its first assignment for good; with
   * a new signature it can ask again after adding money, and buyerCap rises if the new money traces to the same place.
   *
   * Tracing needs the wallet's own signature over permitMessage(): otherwise anyone could trigger it at a moment of
   * their choosing, for instance just after sending the wallet a transfer. Fetching the permit it already has needs
   * no signature: it can't change anything.
   */
  async permit(slug: string, walletIn: string, signature?: Hex) {
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const wallet = getAddress(walletIn);
    const rec = this.get(slug);
    if (rec.mode !== "instant") throw new LaunchError("this launch uses an allowlist: register, then use your proof");
    const o = rec.onchain;
    if (!o) throw new LaunchError("launch is not deployed yet", 409);
    const now = this.now();
    if (now >= o.windowEnd) throw new LaunchError("the window has closed: trading is open to everyone", 410);
    const signer = this.d.permitSigner;
    if (!signer) throw new LaunchError("PERMIT_SIGNER_KEY is not set on this server", 503);

    let assignment = (rec.permits ?? []).find((p) => p.wallet === wallet);
    let note: string | undefined;
    if (!assignment && !signature) throw new LaunchError("sign the message from /messages/permit with this wallet to get its limit", 401);
    if (signature) {
      const ok = await this.d.verify(wallet, permitMessage(slug, wallet, rec.chainId), signature);
      if (!ok) throw new LaunchError("signature does not match wallet", 401);
      const tiers = tiersOf(rec);
      const spent = assignment ? await this.windowSpent(o, wallet) : 0n;
      const c = await this.traceCandidate(wallet, tiers, spent);
      // Every tier needs money to trace, and in an empty wallet any stray transfer would look like its funder.
      const minBalance = minBalanceFor(tiers.capWei);
      if (!assignment && c.balance < minBalance) {
        throw new LaunchError(`fund this wallet first: it needs at least ${formatEther(minBalance)} ETH to get a limit`, 409);
      }
      // Assigned under the lock, against every assignment made so far (including ones made while tracing).
      const done = this.update(slug, (cur) => {
        const list = cur.permits ?? [];
        const i = list.findIndex((p) => p.wallet === wallet);
        const have = list[i];
        const a = assignInstant(slug, list.filter((p) => p !== have), c, tiers, this.now(), this.d.excluded);
        const buyerCap = buyerCapFor(slug, a, c, tiers);
        if (!have) {
          const row: PermitAssignment = {
            wallet,
            ...a,
            buyerCap: buyerCap.toString(),
            at: this.now(),
            nonce: c.nonce,
            ...(c.firstFundedAt !== undefined ? { firstFundedAt: c.firstFundedAt } : {}),
          };
          cur.permits = [...list, row];
          return { row };
        }
        if (a.entityId !== have.entityId) return { row: have, note: "The added money traces somewhere else than this wallet's first limit, so the limit stays as it was." };
        if (buyerCap <= BigInt(have.buyerCap ?? "0")) return { row: have, note: "Nothing new to add: this wallet's limit already covers its traced money." };
        // Everything ever traced stays on record, so a wallet can't drop a funder by asking again.
        const row: PermitAssignment = { ...have, buyerCap: buyerCap.toString(), updatedAt: this.now(), ...mergeEvidence(have, a) };
        cur.permits = list.map((p, j) => (j === i ? row : p));
        return { row };
      });
      assignment = done.row;
      note = done.note;
    }
    if (!assignment) throw new LaunchError("no limit for this wallet yet", 409);

    // Valid until the window closes: the assignment never changes and the permit only works for this wallet, so a
    // wallet that has its permit can still buy if the engine goes offline later in the window.
    const deadline = o.windowEnd;
    const buyerCap = assignment.buyerCap ?? "0";
    const proof = await signPermit(signer, {
      chainId: rec.chainId,
      hook: o.key.hooks,
      poolId: o.poolId,
      buyer: wallet,
      entityId: assignment.entityId,
      entityCap: BigInt(assignment.cap),
      buyerCap: BigInt(buyerCap),
      deadline,
    });
    const members = (this.get(slug).permits ?? []).filter((p) => p.entityId === assignment!.entityId).length;
    const all = this.get(slug).permits ?? [];
    return { ...assignment, buyerCap, tier: effectiveTier(assignment, all), deadline, proof, entityMembers: members, ...(note ? { note } : {}) };
  }

  /** A wallet's funding as an instant launch sees it: hop-1/hop-2 edges (exclusions applied later), nonce, first funding. */
  private async traceCandidate(wallet: Address, tiers: InstantTiers, spent = 0n): Promise<Candidate & { balance: bigint }> {
    const rpc = this.d.rpc();
    const code = await rpc.call<Hex>("eth_getCode", [wallet, "latest"]);
    if (code !== "0x" && !code.startsWith("0xef0100")) {
      throw new LaunchError("smart-contract wallets can't buy in an instant window: use an EOA", 403);
    }
    const head = BigInt(await rpc.call<Hex>("eth_blockNumber", []));
    const blockTime = await measureBlockTime(rpc, head);
    const windowBlocks =
      blockTime > 0 && this.d.fundingWindowHours > 0 ? BigInt(Math.ceil((this.d.fundingWindowHours * 3600) / blockTime)) : head;
    const history = this.d.history(rpc);
    const traced = await traceFunding(history, [{ wallet, beforeBlock: head }], {
      windowBlocks,
      excluded: this.d.excluded,
      maxHops: 2,
      fundingTokens: this.d.fundingTokens ?? [],
      rpc,
    });
    const nonce = Number(BigInt(await rpc.call<Hex>("eth_getTransactionCount", [wallet, "latest"])));
    // Same block as the trace: money that lands in between isn't in either.
    const balance = BigInt(await rpc.call<Hex>("eth_getBalance", [wallet, hex(head)]));
    // The transfer index can run behind the chain. Money from the last minute that it doesn't show yet can't be
    // traced, so ask again rather than decide without it. (rpc-scan reads the chain itself.)
    if (history.name !== "rpc-scan" && head > INDEX_LAG_BLOCKS) {
      const since = head - INDEX_LAG_BLOCKS;
      const before = BigInt(await rpc.call<Hex>("eth_getBalance", [wallet, hex(since)]));
      const seen = [...traced.edges, ...traced.serviceEdges]
        .filter((e) => e.hop === 1 && !e.asset && e.blockNumber > since)
        .reduce((t, e) => t + e.value, 0n);
      if (balance > before + seen + minBalanceFor(tiers.capWei)) {
        throw new LaunchError("ETH just arrived in this wallet and Kin can't trace it yet. Try again in a minute.", 409);
      }
    }
    // One whole token is the least that counts: 1 unit of USDC must not make its sender a funder.
    const tokenFloors: Record<string, bigint> = {};
    for (const t of this.d.fundingTokens ?? []) {
      const decimals = Number(BigInt(await rpc.call<Hex>("eth_call", [{ to: t, data: "0x313ce567" }, "latest"])));
      tokenFloors[t.toLowerCase()] = 10n ** BigInt(decimals);
    }
    const c = {
      wallet,
      nonce,
      balance,
      spent,
      tokenFloors,
      firstFundedAt: traced.firstFundedAt.get(wallet.toLowerCase()),
      edges: traced.edges,
      serviceEdges: traced.serviceEdges,
    };
    const settled = tiers.settleHours ? await this.settledMoney(rpc, head, c, tiers.settleHours) : undefined;
    return { ...c, ...(settled !== undefined ? { settled } : {}) };
  }

  /**
   * How much of the wallet's balance was already held `hours` ago: by the wallet itself (less what it has since spent
   * here), or by a sender on record, for what that sender has sent since. Everything else is new money.
   */
  private async settledMoney(rpc: Rpc, head: bigint, c: Candidate & { balance: bigint; spent: bigint }, hours: number): Promise<bigint> {
    const { balance, spent } = c;
    const { timestamp } = await rpc.call<{ timestamp: Hex }>("eth_getBlockByNumber", [hex(head), false]);
    const blocks = await settleBlocks(rpc, head, Number(BigInt(timestamp)), hours);
    if (!blocks) return 0n; // the chain itself is younger than that
    const cutoff = blocks[0]!;
    const own = await heldAt(rpc, c.wallet, blocks);
    let total = own > spent ? own - spent : 0n;
    const { sources } = fundingSources(c, this.d.excluded);
    const direct = sources.filter((x) => x.hop === 1).map((x) => x.address.toLowerCase());
    const parts = await Promise.all(
      direct.map(async (f) => {
        const recent = c.edges.filter((e) => e.hop === 1 && !e.asset && e.from.toLowerCase() === f && e.blockNumber > cutoff);
        if (recent.length === 0) return 0n;
        const sent = recent.reduce((t, e) => t + e.value, 0n);
        const first = recent.reduce((t, e) => (e.blockNumber < t ? e.blockNumber : t), head);
        // Checked up to its first transfer: after that the sender rightly holds less.
        const held = await heldAt(rpc, getAddress(f), blocks.filter((b) => b < first));
        return held < sent ? held : sent;
      }),
    );
    for (const p of parts) total += p;
    return total < balance ? total : balance;
  }

  /** What the hook has recorded this wallet as spending in the window. */
  private async windowSpent(o: NonNullable<LaunchRecord["onchain"]>, wallet: Address): Promise<bigint> {
    const data = encodeFunctionData({ abi: kinHookAbi, functionName: "buyerSpent", args: [o.poolId, wallet] });
    return BigInt(await this.d.rpc().call<Hex>("eth_call", [{ to: o.key.hooks, data }, "latest"]));
  }

  /**
   * Instant launches: what the engine would assign this wallet right now, without handing anything out. A wallet
   * that already has an assignment gets it back (assigned: true). Nothing is saved, so asking changes no one's cap.
   */
  async preview(slug: string, walletIn: string) {
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const wallet = getAddress(walletIn);
    const rec = this.get(slug);
    if (rec.mode !== "instant") throw new LaunchError("this launch uses an allowlist", 404);
    const all = rec.permits ?? [];
    const have = all.find((p) => p.wallet === wallet);
    const members = (id: Hex, extra: number) => all.filter((p) => p.entityId === id).length + extra;
    if (have) return { ...have, tier: effectiveTier(have, all), assigned: true, entityMembers: members(have.entityId, 0) };
    const tiers = tiersOf(rec);
    const candidate = await this.traceCandidate(wallet, tiers);
    const a = assignInstant(slug, all, candidate, tiers, this.now(), this.d.excluded);
    return { wallet, ...a, buyerCap: buyerCapFor(slug, a, candidate, tiers).toString(), nonce: candidate.nonce, assigned: false, entityMembers: members(a.entityId, 1) };
  }

  /** Every assignment handed out for an instant launch, in order. */
  permits(slug: string): PermitAssignment[] {
    const rec = this.get(slug);
    if (rec.mode !== "instant") throw new LaunchError("this launch uses an allowlist", 404);
    return rec.permits ?? [];
  }

  /** What one wallet needs to see: registered? on the allowlist (live version)? its entry. */
  async walletStatus(slug: string, walletIn: string) {
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const w = getAddress(walletIn);
    const rec = this.get(slug);
    if (rec.mode === "instant") {
      const list = rec.permits ?? [];
      const a = list.find((p) => p.wallet === w) ?? null;
      return {
        wallet: w,
        registered: false,
        registeredAt: null,
        verified: false,
        entry: a ? { wallet: w, entityId: a.entityId, tier: effectiveTier(a, list), cap: a.cap, proof: [] as Hex[] } : null,
        entityMembers: a ? list.filter((p) => p.entityId === a.entityId).length : null,
        disputes: [],
      };
    }
    const reg = rec.registrations.find((r) => r.wallet === w) ?? null;
    let entry: AllowlistEntry | null = null;
    let entityMembers: number | null = null;
    if (rec.allowlist) {
      const all = await this.entries(slug);
      entry = all.find((x) => x.wallet === w) ?? null;
      if (entry) entityMembers = all.filter((x) => x.entityId === entry!.entityId).length;
    }
    const disputes = rec.disputes.filter((d) => d.wallet === w).map(({ signature: _s, ...d }) => d);
    const verified = (rec.verifications ?? []).some((v) => v.wallet === w);
    return { wallet: w, registered: !!reg, registeredAt: reg?.at ?? null, verified, entry, entityMembers, disputes };
  }

  async dispute(slug: string, walletIn: string, reason: string, signature: Hex): Promise<Dispute> {
    const rec = this.get(slug);
    if (!isAddress(walletIn)) throw new LaunchError("invalid wallet");
    const wallet = getAddress(walletIn);
    const text = reason.trim();
    if (text.length < 3 || text.length > 1000) throw new LaunchError("reason must be 3-1000 characters");
    if (rec.mode === "instant") throw new LaunchError("instant launches have no allowlist to dispute; every assignment is public");
    if (rec.onchain && this.now() >= rec.onchain.windowStart) throw new LaunchError("disputes close when the window starts");
    const ok = await this.d.verify(wallet, disputeMessage(slug, wallet, rec.chainId, text), signature);
    if (!ok) throw new LaunchError("signature does not match wallet", 401);
    return this.update(slug, (cur) => {
      if (cur.onchain && this.now() >= cur.onchain.windowStart) throw new LaunchError("disputes close when the window starts");
      const d: Dispute = {
        id: `D${cur.disputes.length + 1}`,
        wallet,
        reason: text,
        signature,
        at: this.now(),
        status: "open",
        resolution: null,
      };
      cur.disputes.push(d);
      return d;
    });
  }

  /** Admin decision. `unlink` makes the next build ignore the wallet's funding links. */
  resolveDispute(slug: string, id: string, accept: boolean, note: string, unlink: boolean) {
    return this.update(slug, (rec) => {
      const d = rec.disputes.find((x) => x.id === id);
      if (!d) throw new LaunchError("dispute not found", 404);
      d.status = accept ? "accepted" : "rejected";
      d.resolution = note || null;
      if (accept && unlink && !rec.overrides.some((o) => o.wallet === d.wallet)) {
        rec.overrides.push({ wallet: d.wallet, action: "unlink", disputeId: d.id });
      }
      return d;
    });
  }

  /** Record (or clear) a sent-but-unconfirmed createLaunch transaction. */
  setPendingDeploy(slug: string, pending: LaunchRecord["pendingDeploy"] | null) {
    return this.update(slug, (rec) => {
      if (pending) rec.pendingDeploy = pending;
      else delete rec.pendingDeploy;
      return rec;
    });
  }

  attachOnchain(slug: string, onchain: NonNullable<LaunchRecord["onchain"]>) {
    this.rootCache.delete(slug);
    return this.update(slug, (rec) => {
      rec.onchain = onchain;
      delete rec.pendingDeploy; // confirmed
      return rec;
    });
  }

  /** Public view: no signatures. */
  publicView(rec: LaunchRecord) {
    const permits = rec.permits ?? [];
    return {
      slug: rec.slug,
      mode: rec.mode ?? "allowlist",
      demo: !!rec.demo,
      public: !!rec.public,
      creator: rec.creator ?? null,
      plainTwin: rec.plainTwin ?? null,
      chainId: rec.chainId,
      name: rec.name,
      symbol: rec.symbol,
      createdAt: rec.createdAt,
      registrationClosesAt: rec.registrationClosesAt,
      minBalanceWei: rec.minBalanceWei ?? null,
      tiers: rec.tiers,
      window: rec.window,
      registrations: rec.registrations.length,
      verifiedWallets: (rec.verifications ?? []).length,
      baseVerify: !!this.d.baseVerify,
      disputes: rec.disputes.map(({ signature: _s, ...x }) => x),
      allowlist: rec.allowlist,
      onchain: rec.onchain,
      instant:
        rec.mode === "instant"
          ? {
              evidenceHash: rec.instant?.evidenceHash ?? null,
              wallets: permits.length,
              entities: new Set(permits.map((p) => p.entityId)).size,
              linkedWallets: permits.filter((p) => effectiveTier(p, permits) === "linked").length,
              freshWallets: permits.filter((p) => p.tier === "fresh").length,
            }
          : null,
    };
  }
}

/** Blocks the transfer index is given to catch up (about a minute on Base). */
const INDEX_LAG_BLOCKS = 30n;

function tiersOf(rec: LaunchRecord): InstantTiers {
  const capWei = BigInt(rec.tiers.capWei);
  return {
    capWei,
    freshPoolCapWei: BigInt(rec.tiers.freshPoolCapWei),
    freshMaxNonce: rec.tiers.freshMaxNonce,
    freshMaxAgeHours: rec.tiers.freshMaxAgeHours ?? 0,
    minFundingWei: minFundingFor(capWei),
    settleHours: rec.tiers.settleHours ?? 0,
  };
}

/** Union of two traces of one wallet: every transfer, and each sender's largest share. */
function mergeEvidence(have: PermitAssignment, now: Pick<PermitAssignment, "links" | "sources">) {
  const links = new Map([...have.links, ...now.links].map((l) => [`${l.txHash}:${l.from}:${l.to}:${l.asset ?? ""}`, l]));
  const sources = new Map<string, NonNullable<PermitAssignment["sources"]>[number]>();
  for (const x of [...(have.sources ?? []), ...(now.sources ?? [])]) {
    const k = `${x.hop}:${x.address}:${x.wei === undefined ? "token" : "eth"}`;
    const cur = sources.get(k);
    if (!cur || x.bps > cur.bps) sources.set(k, x);
  }
  return { links: [...links.values()], sources: [...sources.values()] };
}

/** An entity's first wallet is "aged" until another wallet joins it; then all its wallets are "linked". */
function effectiveTier(a: PermitAssignment, all: PermitAssignment[]): PermitAssignment["tier"] {
  if (a.tier === "fresh") return "fresh";
  return all.filter((p) => p.entityId === a.entityId).length > 1 ? "linked" : a.tier;
}
