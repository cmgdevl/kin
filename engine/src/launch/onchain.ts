import { chainTransport } from "../data/transport";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  keccak256,
  parseEventLogs,
  toBytes,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { kinHookAbi, kinLaunchFactoryAbi } from "../abi/kin";
import { chainFor } from "../sandbox/relayer";
import type { LaunchService } from "./service";
import { assertPermitFormat } from "./instant";
import { launchParams } from "../launchParams";
import { dataDir } from "../paths";
import { withAdminLock } from "../adminLock";

export { withAdminLock };

/** Launch-side onchain actions, shared by the admin CLI and the local seeding script. */
export function adminClients(opts: { rpcUrl: string; chainId: number; adminKey: Hex; deploymentPath: string }) {
  const dep = JSON.parse(readFileSync(opts.deploymentPath, "utf8"));
  const chain = chainFor(opts.chainId, opts.rpcUrl);
  return {
    pub: createPublicClient({ chain, transport: chainTransport(opts.rpcUrl, opts.chainId) }) as PublicClient,
    wallet: createWalletClient({ chain, transport: chainTransport(opts.rpcUrl, opts.chainId), account: privateKeyToAccount(opts.adminKey) }),
    factory: getAddress(dep.factory) as Address,
    hook: getAddress(dep.kinHook) as Address,
    /** The hook's minimum review period (seconds), from the deployment file; 0 if it doesn't record one. */
    minReviewPeriod: Number(dep.minReviewPeriod ?? 0),
    /** The hook's window and lock bounds (seconds), when the deployment file records them. */
    limits: dep.minWindow !== undefined ? { minWindow: Number(dep.minWindow), maxWindow: Number(dep.maxWindow), maxLock: Number(dep.maxLock) } : null,
  };
}

type Clients = ReturnType<typeof adminClients>;

/**
 * factory.createLaunch. Allowlist launches commit the built root; the window opens after the dispute period.
 * Instant launches commit root 0 and the hash of their policy file; the window opens after `delayAfterBuildSec`
 * (at least the hook's minimum review period), and buyers get permits from the engine.
 */
export function deployLaunch(svc: LaunchService, slug: string, c: Clients) {
  return withAdminLock(() => deployLaunchNow(svc, slug, c));
}

/**
 * What became of a transaction this engine sent: mined (with its receipt), still pending, or dropped (unknown to the
 * node). An RPC error is rethrown, never read as "dropped", so a flaky node can't trigger a second deploy.
 */
export async function resolveSentTx(c: Pick<Clients, "pub">, hash: Hex) {
  try {
    const rcpt = await c.pub.getTransactionReceipt({ hash });
    return { state: "mined" as const, rcpt };
  } catch (e) {
    if ((e as Error).name !== "TransactionReceiptNotFoundError") throw e;
  }
  try {
    await c.pub.getTransaction({ hash });
    return { state: "pending" as const };
  } catch (e) {
    if ((e as Error).name !== "TransactionNotFoundError") throw e;
    return { state: "dropped" as const };
  }
}

/** Record a mined createLaunch on the launch, from its receipt and the window it was sent with. */
function attachFromReceipt(
  svc: LaunchService,
  slug: string,
  hash: Hex,
  rcpt: { status: string; logs: Parameters<typeof parseEventLogs>[0]["logs"] },
  p: NonNullable<ReturnType<LaunchService["get"]>["pendingDeploy"]>,
) {
  const [ev] = parseEventLogs({ abi: kinLaunchFactoryAbi, logs: rcpt.logs, eventName: "LaunchCreated" });
  if (!ev) throw new Error(`createLaunch ${hash} has no LaunchCreated event`);
  const k = ev.args.key;
  return svc.attachOnchain(slug, {
    poolId: ev.args.id as Hex,
    key: { currency0: k.currency0, currency1: k.currency1, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks },
    token: ev.args.token,
    launchTx: hash,
    windowStart: p.windowStart,
    windowEnd: p.windowEnd,
    lockDuration: p.lockDuration,
    rootVersion: p.rootVersion,
  }).onchain!;
}

async function deployLaunchNow(svc: LaunchService, slug: string, c: Clients) {
  let rec = svc.get(slug);
  const instant = rec.mode === "instant";
  if (!instant && !rec.allowlist) throw new Error("build the allowlist first");
  if (rec.onchain) throw new Error("already deployed");
  // A deploy that was sent earlier but never confirmed (e.g. the receipt wait timed out): resolve that transaction
  // first. Only a reverted or dropped one is sent again, so a slow RPC never produces a second pool.
  if (rec.pendingDeploy) {
    const p = rec.pendingDeploy;
    const r = await resolveSentTx(c, p.tx);
    if (r.state === "pending") throw new Error(`createLaunch ${p.tx} is still pending; it will be picked up when it confirms`);
    if (r.state === "mined" && r.rcpt.status === "success") {
      const onchain = attachFromReceipt(svc, slug, p.tx, r.rcpt, p);
      if (!instant) await publishMirror(svc, slug);
      return onchain;
    }
    svc.setPendingDeploy(slug, null); // reverted or dropped: deploy afresh
    rec = svc.get(slug);
  }
  let commit = rec.allowlist
    ? { root: rec.allowlist.root, evidenceHash: rec.allowlist.evidenceHash, stats: rec.allowlist.stats, version: rec.allowlist.version }
    : null;
  if (instant) {
    const signer = await c.pub.readContract({ address: c.hook, abi: kinHookAbi, functionName: "permitSigner" });
    const policy = svc.instantPolicyFor(rec);
    const want = (JSON.parse(policy.json) as { permitSigner: string }).permitSigner;
    if (signer.toLowerCase() !== want.toLowerCase()) {
      throw new Error(`this hook trusts permit signer ${signer}, but PERMIT_SIGNER_KEY is ${want}`);
    }
    await assertPermitFormat(c.pub, c.hook);
    svc.setInstantPolicy(slug, policy.json, policy.hash);
    const zero = `0x${"00".repeat(32)}` as Hex;
    commit = { root: zero, evidenceHash: policy.hash, stats: { allowlistedWallets: 0, entities: 0, linkedWallets: 0, freshWallets: 0 }, version: 0 };
  }
  const head = await c.pub.getBlock();
  // The hook requires windowStart >= (the block that mines this tx) + its review period. A delay equal to the
  // review period would revert by the few seconds it takes to mine, so keep a two-minute margin when the hook has one.
  const delay = c.minReviewPeriod > 0 ? Math.max(rec.window.delayAfterBuildSec, c.minReviewPeriod + 120) : Math.max(rec.window.delayAfterBuildSec, 5); // the block that mines this comes after `head`
  const windowStart = head.timestamp + BigInt(delay);
  const hash = await c.wallet.writeContract({
    address: c.factory,
    abi: kinLaunchFactoryAbi,
    functionName: "createLaunch",
    args: [
      {
        name: rec.name,
        symbol: rec.symbol,
        ...launchParams(),
        root: commit!.root,
        evidenceHash: commit!.evidenceHash,
        stats: commit!.stats,
        windowStart,
        windowEnd: windowStart + BigInt(rec.window.lengthSec),
        lockDuration: BigInt(rec.window.lockSec),
        // Hashed, not padded: a padded string overflows bytes32 for slugs longer than 14 characters.
        salt: keccak256(toBytes(`kin:${slug}:${Date.now()}`)),
      },
      false,
    ],
    chain: c.wallet.chain,
    account: c.wallet.account,
  });
  // Saved before waiting: if the wait fails, the launch still knows which transaction may have created its pool.
  const pending = {
    tx: hash,
    windowStart: Number(windowStart),
    windowEnd: Number(windowStart) + rec.window.lengthSec,
    lockDuration: rec.window.lockSec,
    rootVersion: commit!.version,
  };
  svc.setPendingDeploy(slug, pending);
  const rcpt = await c.pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") {
    svc.setPendingDeploy(slug, null);
    throw new Error(`createLaunch reverted: ${hash}`);
  }
  const onchain = attachFromReceipt(svc, slug, hash, rcpt, pending);
  if (!instant) await publishMirror(svc, slug);
  return onchain;
}

/**
 * Write DATA_DIR/publish/<slug>.json: the public launch record plus every allowlist entry with its proof, for the
 * version that is onchain. Pin or host it anywhere static (IPFS, a bucket) and point the web app's
 * NEXT_PUBLIC_LAUNCH_MIRROR at it, so buyers can still get their proofs if this engine is down during the window.
 */
export async function publishMirror(svc: LaunchService, slug: string) {
  const dir = join(dataDir(), "publish");
  mkdirSync(dir, { recursive: true });
  const body = { schema: "kin-launch-mirror/1", launch: svc.publicView(svc.get(slug)), entries: await svc.entries(slug) };
  const path = join(dir, `${slug}.json`);
  writeFileSync(path, JSON.stringify(body));
  return path;
}

export async function updateRoot(svc: LaunchService, slug: string, c: Clients) {
  const rec = svc.get(slug);
  if (!rec.onchain || !rec.allowlist) throw new Error("not deployed");
  if (rec.allowlist.version === rec.onchain.rootVersion) throw new Error("onchain root is already the latest version");
  const hash = await c.wallet.writeContract({
    address: c.hook,
    abi: kinHookAbi,
    functionName: "updateAllowlist",
    args: [rec.onchain.poolId, rec.allowlist.root, rec.allowlist.evidenceHash, rec.allowlist.stats],
    chain: c.wallet.chain,
    account: c.wallet.account,
  });
  const rcpt = await c.pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new Error(`updateAllowlist reverted: ${hash}`);
  // A late root change pushes the window back (the hook keeps a minimum review period): record where it is now.
  const l = await c.pub.readContract({ address: c.hook, abi: kinHookAbi, functionName: "getLaunch", args: [rec.onchain.poolId] });
  svc.attachOnchain(slug, {
    ...rec.onchain,
    rootVersion: rec.allowlist.version,
    windowStart: Number(l.windowStart),
    windowEnd: Number(l.windowEnd),
  });
  await publishMirror(svc, slug);
  return hash;
}

/** Optional: emits the receipt event. The receipt is final at windowEnd without it. */
export async function finalizeLaunch(svc: LaunchService, slug: string, c: Clients) {
  const rec = svc.get(slug);
  if (!rec.onchain) throw new Error("not deployed");
  const hash = await c.wallet.writeContract({
    address: c.hook,
    abi: kinHookAbi,
    functionName: "finalize",
    args: [rec.onchain.poolId],
    chain: c.wallet.chain,
    account: c.wallet.account,
  });
  const rcpt = await c.pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new Error(`finalize reverted: ${hash}`);
  return hash;
}
