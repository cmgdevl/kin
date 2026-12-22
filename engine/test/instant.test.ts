import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  keccak256,
  parseEther,
  recoverMessageAddress,
  recoverTypedDataAddress,
  compactSignatureToSignature,
  serializeSignature,
  toBytes,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RpcScanHistory } from "../src/data/history";
import { Rpc } from "../src/data/rpc";
import { assignInstant, buyerCapFor, fundingSources, instantFreshPoolId, PERMIT_TYPES, poolWalletCap, type PermitAssignment } from "../src/launch/instant";
import { permitMessage } from "../src/launch/registration";
import { LaunchError, LaunchService } from "../src/launch/service";
import { LaunchStore } from "../src/launch/store";
import { chainFor } from "../src/sandbox/relayer";
import type { FundingEdge } from "../src/types";

const tiers = { capWei: parseEther("1"), freshPoolCapWei: parseEther("0.5"), freshMaxNonce: 0, freshMaxAgeHours: 0 };
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
// A material transfer by default: half the 1 ETH cap.
const edge = (from: number, to: number, hop: 1 | 2, value = parseEther("0.5"), timestamp = 1): FundingEdge => ({
  from: A(from),
  to: A(to),
  txHash: `0x${(from * 1000 + to).toString(16).padStart(64, "0")}` as Hex,
  blockNumber: 1n,
  timestamp,
  value,
  hop,
});
const row = (wallet: number, a: ReturnType<typeof assignInstant>, at = 10_000): PermitAssignment => ({ wallet: A(wallet), ...a, at, nonce: 5 });

describe("assignInstant", () => {
  test("wallets with the same funder share one entity and its cap, whoever buys first", () => {
    const first = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: [edge(100, 1, 1)] }, tiers, 0, new Set());
    expect(first.tier).toBe("aged");
    const second = assignInstant("x", [row(1, first)], { wallet: A(2), nonce: 5, edges: [edge(100, 2, 1)] }, tiers, 0, new Set());
    expect(second.entityId).toBe(first.entityId);
    expect(second.tier).toBe("linked");
    expect(second.cap).toBe(first.cap);
    expect(second.via).toBe(A(100));
  });

  test("a shared funder two hops back links too; so does funding, or being funded by, an earlier buyer", () => {
    const first = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: [edge(100, 1, 1), edge(200, 100, 2)] }, tiers, 0, new Set());
    const prior = [row(1, first)];
    const viaHop2 = assignInstant("x", prior, { wallet: A(3), nonce: 5, edges: [edge(300, 3, 1), edge(200, 300, 2)] }, tiers, 0, new Set());
    expect(viaHop2.entityId).toBe(first.entityId);
    const parent = assignInstant("x", prior, { wallet: A(100), nonce: 5, edges: [] }, tiers, 0, new Set());
    expect(parent.entityId).toBe(first.entityId);
    // Funding the next wallet only after getting a limit is not a way out.
    const child = assignInstant("x", prior, { wallet: A(4), nonce: 5, edges: [edge(1, 4, 1, parseEther("0.5"), 20_000)] }, tiers, 0, new Set());
    expect(child.entityId).toBe(first.entityId);
  });

  test("dust links no one, at either hop", () => {
    const holder = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: [edge(100, 1, 1)] }, tiers, 0, new Set());
    const cex = new Set([A(999).toLowerCase()]);
    const real = edge(999, 5, 1, parseEther("2")); // the victim's own money, from an exchange
    const assign = (edges: FundingEdge[]) => assignInstant("x", [row(1, holder)], { wallet: A(5), nonce: 5, edges }, tiers, 0, cex).entityId;
    expect(assign([edge(1, 5, 1, 1n), real])).not.toBe(holder.entityId);
    // Above the 0.1 ETH minimum, but about 9% of what the wallet received.
    expect(assign([edge(100, 5, 1, parseEther("0.2")), real])).not.toBe(holder.entityId);
    // The wallet's real funder was dusted by the holder.
    expect(assign([edge(300, 5, 1), edge(999, 300, 2, parseEther("2")), edge(1, 300, 2, 1n)])).not.toBe(holder.entityId);
    // A real contribution does link.
    expect(assign([edge(100, 5, 1, parseEther("1")), real])).toBe(holder.entityId);
  });

  test("dust links no one even when the trace can't show the wallet's real money", () => {
    const from = (c: Partial<Parameters<typeof fundingSources>[0]>) =>
      fundingSources({ wallet: A(5), edges: [], ...c }, new Set()).sources.map((x) => x.address);
    const dust = edge(1, 5, 1, 1n);
    // Funded by an unlabelled exchange (a service): its payment is income, not a link.
    expect(from({ edges: [dust], serviceEdges: [edge(999, 5, 1, parseEther("2"))] })).toEqual([]);
    // Funded before the trace starts, or pushed out of it by a flood of dust: the balance still shows it.
    expect(from({ edges: Array(20).fill(dust), balance: parseEther("2") })).toEqual([]);
    // The same flood on the wallet's funder: it had at least what it passed on.
    expect(from({ edges: [edge(300, 5, 1), ...Array(20).fill(edge(1, 300, 2, 1n))] })).toEqual([A(300)]);
    // Tokens: WETH is ETH; any other token counts from one whole token.
    const weth = "0x4200000000000000000000000000000000000006" as Address;
    const usdc = A(0x05dc);
    expect(from({ edges: [{ ...dust, asset: weth }], balance: parseEther("2") })).toEqual([]);
    const tokenFloors = { [usdc.toLowerCase()]: 1_000_000n };
    expect(from({ edges: [{ ...dust, asset: usdc }], tokenFloors })).toEqual([]);
    expect(from({ edges: [{ ...dust, value: 500_000_000n, asset: usdc }], tokenFloors })).toEqual([A(1)]);
  });

  test("hiding a funder fails: splitting the payment, tiny funding, cycling your own ETH, paying the funder first", () => {
    const F = A(100);
    const from = (edges: FundingEdge[]) => fundingSources({ wallet: A(5), edges }, new Set()).sources.map((x) => x.address);
    expect(from(Array.from({ length: 5 }, () => edge(100, 5, 1, parseEther("0.03"))))).toContain(F);
    expect(from([edge(100, 5, 1, parseEther("0.01"))])).toContain(F); // below the minimum, but all it has
    // 5 -> 77 -> 5 with 2 ETH of its own: netted off, so the real funder still counts.
    expect(from([edge(100, 5, 1), edge(77, 5, 1, parseEther("2")), edge(5, 77, 2, parseEther("2"))])).toEqual([F]);
    expect(from([edge(100, 5, 1), edge(5, 100, 2, 1n)])).toContain(F);
  });

  test("exchanges never link; fresh wallets share the pool; unrelated aged wallets get their own cap", () => {
    const cex = new Set([A(999).toLowerCase()]);
    const a = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: [edge(999, 1, 1)] }, tiers, 0, cex);
    const b = assignInstant("x", [row(1, a)], { wallet: A(2), nonce: 5, edges: [edge(999, 2, 1)] }, tiers, 0, cex);
    expect(b.entityId).not.toBe(a.entityId);
    expect(b.tier).toBe("aged");
    const f = assignInstant("x", [], { wallet: A(7), nonce: 0, edges: [] }, tiers, 0, new Set());
    expect(f.tier).toBe("fresh");
    expect(f.entityId).toBe(instantFreshPoolId("x"));
    expect(f.cap).toBe(tiers.freshPoolCapWei.toString());
    // Young by age: first funded an hour ago with freshMaxAgeHours = 24.
    const young = assignInstant("x", [], { wallet: A(8), nonce: 3, firstFundedAt: 1000, edges: [] }, { ...tiers, freshMaxAgeHours: 24 }, 1000 + 3600, new Set());
    expect(young.tier).toBe("fresh");
  });

  test("one payment split across many wallets still links: shares add up behind the payers", () => {
    // Funder 100 pays 6 payers, and each payer sends every wallet a sixth: no single sender is above 17%.
    const split = (w: number, first: number): FundingEdge[] =>
      Array.from({ length: 6 }, (_, i) => [edge(first + i, w, 1, parseEther("0.1")), edge(100, first + i, 2, parseEther("5"))]).flat();
    const one = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: split(1, 200) }, tiers, 0, new Set());
    // The same payers, and a different set of payers behind the same funder.
    for (const [w, first] of [[2, 200], [3, 300]] as const) {
      expect(assignInstant("x", [row(1, one)], { wallet: A(w), nonce: 5, edges: split(w, first) }, tiers, 0, new Set()).entityId).toBe(one.entityId);
    }
    // The same payers with nobody known behind them.
    const blind = (w: number) => split(w, 200).filter((e) => e.hop === 1);
    const b1 = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: blind(1) }, tiers, 0, new Set());
    expect(assignInstant("x", [row(1, b1)], { wallet: A(2), nonce: 5, edges: blind(2) }, tiers, 0, new Set()).entityId).toBe(b1.entityId);
  });

  test("a busy past hides nothing: shares are of the money a wallet holds now", () => {
    const one = assignInstant("x", [], { wallet: A(1), nonce: 5, edges: [edge(100, 1, 1)] }, tiers, 0, new Set());
    const busy = [edge(100, 2, 1), edge(999, 2, 1, parseEther("500"))]; // received 500 ETH long ago, spent since
    const c = { wallet: A(2), nonce: 900, edges: busy, balance: parseEther("0.5") };
    expect(assignInstant("x", [row(1, one)], c, tiers, 0, new Set()).entityId).toBe(one.entityId);
  });

  test("money that wasn't held long enough shares the pool; held money gets its own limit, for that amount", () => {
    const t = { ...tiers, settleHours: 72 };
    const c = { wallet: A(1), nonce: 9, edges: [], balance: parseEther("2") };
    const cap = (x: Parameters<typeof assignInstant>[2]) => {
      const a = assignInstant("x", [], x, t, 0, new Set());
      return { a, cap: buyerCapFor("x", a, x, t) };
    };
    const fresh = cap({ ...c, settled: 0n });
    expect(fresh.a).toMatchObject({ entityId: instantFreshPoolId("x"), tier: "fresh", newMoney: true });
    expect(fresh.cap).toBe(poolWalletCap(t));
    expect(poolWalletCap(t)).toBe(parseEther("0.05")); // a tenth of the 0.5 ETH pool
    const part = cap({ ...c, settled: parseEther("0.4") });
    expect(part.a.tier).toBe("aged");
    expect(part.cap).toBe(parseEther("0.4"));
    expect(cap({ ...c, settled: parseEther("2") }).cap).toBe(t.capWei);
    // What it already spent in the window counts towards the total the permit allows.
    expect(cap({ ...c, spent: parseEther("0.4"), settled: parseEther("0.1") }).cap).toBe(parseEther("0.5"));
    // A linked wallet's own part of the shared limit is held money too.
    const linked = assignInstant("x", [row(1, part.a)], { wallet: A(2), nonce: 9, edges: [edge(1, 2, 1)], balance: parseEther("1"), settled: parseEther("0.2") }, t, 0, new Set());
    expect(linked.tier).toBe("linked");
    expect(buyerCapFor("x", linked, { wallet: A(2), nonce: 9, edges: [], balance: parseEther("1"), settled: parseEther("0.2") }, t)).toBe(parseEther("0.2"));
  });

  test("a wallet linked to a fresh-pool wallet joins the fresh pool (one cap, never a second one)", () => {
    const f = assignInstant("x", [], { wallet: A(1), nonce: 0, edges: [edge(100, 1, 1)] }, tiers, 0, new Set());
    const g = assignInstant("x", [row(1, f)], { wallet: A(2), nonce: 9, edges: [edge(100, 2, 1)] }, tiers, 0, new Set());
    expect(g.entityId).toBe(f.entityId);
    expect(g.tier).toBe("fresh");
  });
});

// ------------------------------------------------------------------ service, on a local chain

const PORT = 8549;
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let pub: PublicClient;
const chain = chainFor(31337, RPC);
const acct = () => privateKeyToAccount(generatePrivateKey());

beforeAll(async () => {
  anvil = Bun.spawn(["anvil", "--port", String(PORT), "--silent"], { stdout: "ignore", stderr: "ignore" });
  pub = createPublicClient({ chain, transport: http(RPC) }) as PublicClient;
  for (let i = 0; i < 50; i++) {
    try {
      await pub.getChainId();
      return;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error("anvil did not start");
});
afterAll(() => anvil?.kill());

const setBalance = (a: `0x${string}`, wei: bigint) =>
  pub.request({ method: "anvil_setBalance" as never, params: [a, `0x${wei.toString(16)}`] as never });

describe("LaunchService instant launch", () => {
  test("no registration; permits trace funding at buy time and are signed for the hook", async () => {
    const funder = acct();
    await setBalance(funder.address, parseEther("10"));
    const fw = createWalletClient({ chain, transport: http(RPC), account: funder });
    const bundle = [acct(), acct(), acct()];
    for (const w of bundle) {
      await pub.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: w.address, value: parseEther("0.1") }) });
      // One transaction each, so they are not "fresh": a patient bundler ages its wallets.
      const ww = createWalletClient({ chain, transport: http(RPC), account: w });
      await pub.waitForTransactionReceipt({ hash: await ww.sendTransaction({ to: w.address, value: 1n }) });
    }
    // A brand-new wallet from the same funder joins the bundle's entity (linking wins over freshness).
    const late = acct();
    await pub.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: late.address, value: parseEther("0.1") }) });
    const aged = acct();
    await setBalance(aged.address, parseEther("1"));
    const aw = createWalletClient({ chain, transport: http(RPC), account: aged });
    await pub.waitForTransactionReceipt({ hash: await aw.sendTransaction({ to: aged.address, value: 1n }) });
    const fresh = acct();
    await setBalance(fresh.address, parseEther("1"));

    const signer = privateKeyToAccount(generatePrivateKey());
    const svc = new LaunchService({
      store: new LaunchStore(mkdtempSync(join(tmpdir(), "kin-instant-"))),
      verify: async (address, message, signature) => {
        try {
          return getAddress(await recoverMessageAddress({ message, signature })) === getAddress(address);
        } catch {
          return false;
        }
      },
      rpc: () => new Rpc(RPC),
      history: (rpc) => new RpcScanHistory(rpc),
      excluded: new Set(),
      exclusionsSource: { test: true },
      fundingWindowHours: 72,
      permitSigner: signer,
    });
    const slug = "instant-test";
    const now = Math.floor(Date.now() / 1000);
    svc.create({
      slug,
      chainId: 31337,
      name: "Instant",
      symbol: "INS",
      mode: "instant",
      registrationClosesAt: now,
      tiers: { capWei: parseEther("1").toString(), freshPoolCapWei: parseEther("0.5").toString(), verifiedCapWei: parseEther("1").toString(), freshMaxNonce: 0 },
      window: { delayAfterBuildSec: 0, lengthSec: 600, lockSec: 60 },
    });

    // No registration, no allowlist, no disputes.
    await expect(svc.register(slug, aged.address, "0x" as Hex)).rejects.toThrow(LaunchError);
    await expect(svc.build(slug)).rejects.toThrow("no allowlist");
    // Not deployed yet: no permits.
    await expect(svc.permit(slug, aged.address)).rejects.toThrow("not deployed");

    const policy = svc.instantPolicyFor(svc.get(slug));
    expect(policy.hash).toBe(keccak256(toBytes(policy.json)));
    svc.setInstantPolicy(slug, policy.json, policy.hash);
    const hook = A(0x4c0);
    const poolId = keccak256(toBytes("pool")) as Hex;
    svc.attachOnchain(slug, {
      poolId,
      key: { currency0: A(0), currency1: A(0x70c), fee: 10000, tickSpacing: 200, hooks: hook },
      token: A(0x70c),
      launchTx: poolId,
      windowStart: now,
      windowEnd: now + 600,
      lockDuration: 60,
      rootVersion: 0,
    });
    expect(await svc.evidence(slug)).toBe(policy.json);

    // A first assignment needs the wallet's own signature; nobody else can trigger it.
    const ask = async (a: ReturnType<typeof acct>) => svc.permit(slug, a.address, await a.signMessage({ message: permitMessage(slug, a.address, 31337) }));
    await expect(svc.permit(slug, bundle[0]!.address)).rejects.toThrow("sign the message");
    const stranger = acct();
    const forged = await stranger.signMessage({ message: permitMessage(slug, bundle[0]!.address, 31337) });
    await expect(svc.permit(slug, bundle[0]!.address, forged)).rejects.toThrow("signature does not match");
    // An empty wallet has nothing to trace: it must be funded before it gets a (final) assignment.
    await expect(svc.permit(slug, stranger.address, await stranger.signMessage({ message: permitMessage(slug, stranger.address, 31337) }))).rejects.toThrow("fund this wallet first");
    expect(svc.permits(slug)).toHaveLength(0);
    const p1 = await ask(bundle[0]!);
    const p2 = await ask(bundle[1]!);
    const p3 = await ask(bundle[2]!);
    expect(new Set([p1.entityId, p2.entityId, p3.entityId]).size).toBe(1);
    expect(p3.tier).toBe("linked");
    expect(p3.entityMembers).toBe(3);
    const pa = await ask(aged);
    expect(pa.entityId).not.toBe(p1.entityId);
    expect(pa.tier).toBe("aged");
    const pf = await ask(fresh);
    expect(pf.tier).toBe("fresh");
    expect(pf.cap).toBe(parseEther("0.5").toString());

    // The proof is [deadline, buyerCap, r, yParityAndS], signed by the permit signer over exactly this buyer and entity.
    const [deadlineHex, buyerCapHex, r, yParityAndS] = p2.proof as [Hex, Hex, Hex, Hex];
    expect(BigInt(buyerCapHex)).toBe(BigInt(p2.buyerCap));
    expect(Number(BigInt(deadlineHex))).toBe(p2.deadline);
    const recovered = await recoverTypedDataAddress({
      domain: { name: "KinHook", version: "1", chainId: 31337, verifyingContract: hook },
      types: PERMIT_TYPES,
      primaryType: "KinPermit",
      message: { poolId, buyer: bundle[1]!.address, entityId: p2.entityId, entityCap: BigInt(p2.cap), buyerCap: BigInt(p2.buyerCap), deadline: BigInt(p2.deadline) },
      signature: serializeSignature(compactSignatureToSignature({ r, yParityAndS })),
    });
    expect(recovered).toBe(signer.address);

    // Asking again returns the same entity (the cap is pinned onchain by the first buy).
    const again = await svc.permit(slug, bundle[1]!.address);
    expect(again.entityId).toBe(p2.entityId);
    // Preview: what `late` would get now, without handing anything out.
    const before = svc.permits(slug).length;
    const pv = await svc.preview(slug, late.address);
    expect(pv.assigned).toBe(false);
    expect(pv.tier).toBe("linked");
    expect(pv.entityId).toBe(p1.entityId);
    expect(svc.permits(slug)).toHaveLength(before);
    expect((await svc.preview(slug, bundle[0]!.address)).assigned).toBe(true);
    const pl = await ask(late);
    expect(pl.entityId).toBe(p1.entityId);
    expect(pl.cap).toBe(p1.cap);
    expect(svc.permits(slug)).toHaveLength(6);
    const status = await svc.walletStatus(slug, bundle[0]!.address);
    expect(status.entry?.tier).toBe("linked");
    expect(status.entityMembers).toBe(4);
    const view = svc.publicView(svc.get(slug));
    expect(view.mode).toBe("instant");
    expect(view.instant).toMatchObject({ wallets: 6, entities: 3, linkedWallets: 4, freshWallets: 1 });
  }, 60_000);
});
