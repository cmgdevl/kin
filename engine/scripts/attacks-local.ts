/**
 * Every known way around the limit, run for real on a local chain: wallets are funded over several days of chain time,
 * ask the engine for limits, and buy through KinRouter. Each case has its own launch (limit 1 ETH, new-wallet pool
 * 1 ETH, money must be held 72 h: what a launch made on the site gets) and states the most it may get.
 */
import { createPublicClient, createWalletClient, formatEther, getAddress, http, parseEther, recoverMessageAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { kinHookAbi, kinRouterAbi } from "../src/abi/kin";
import { RpcScanHistory } from "../src/data/history";
import { Rpc } from "../src/data/rpc";
import { adminClients, deployLaunch } from "../src/launch/onchain";
import { permitMessage } from "../src/launch/registration";
import { LaunchService } from "../src/launch/service";
import { LaunchStore } from "../src/launch/store";
import { chainFor } from "../src/sandbox/relayer";

const RPC = process.env.RPC_URL!;
const adminKey = process.env.ADMIN_KEY as Hex;
const deploymentPath = process.env.DEPLOYMENT!;
const dep = JSON.parse(readFileSync(deploymentPath, "utf8")) as { kinRouter: Address; kinHook: Address };
const chain = chainFor(31337, RPC);
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 50 });
const wc = (a: PrivateKeyAccount) => createWalletClient({ chain, transport: http(RPC), account: a });
const raw = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });
const E = parseEther;
const acct = () => privateKeyToAccount(generatePrivateKey());
const many = (n: number) => Array.from({ length: n }, acct);
const give = (a: PrivateKeyAccount, eth: string) => raw("anvil_setBalance", [a.address, `0x${E(eth).toString(16)}`]);
const send = async (from: PrivateKeyAccount, to: PrivateKeyAccount, eth: string) => {
  await pub.waitForTransactionReceipt({ hash: await wc(from).sendTransaction({ to: to.address, value: E(eth), gas: 21_000n }) });
};
const days = async (n: number) => {
  await raw("evm_increaseTime", [Math.round(n * 86_400)]);
  await raw("evm_mine", []);
};

let clock = 0;
const syncClock = async () => (clock = Number((await pub.getBlock()).timestamp));
const svc = new LaunchService({
  store: new LaunchStore(process.env.DATA_DIR!),
  verify: async (address, message, signature) => getAddress(await recoverMessageAddress({ message, signature })) === getAddress(address),
  rpc: () => new Rpc(RPC),
  history: (rpc) => new RpcScanHistory(rpc),
  excluded: new Set(),
  exclusionsSource: { test: true },
  fundingWindowHours: 0, // trace the whole history
  permitSigner: privateKeyToAccount(adminKey),
  now: () => clock,
});
const admin = adminClients({ rpcUrl: RPC, chainId: 31337, adminKey, deploymentPath });

async function launch(slug: string) {
  await syncClock();
  svc.create({
    slug,
    chainId: 31337,
    name: slug,
    symbol: "ATK",
    mode: "instant",
    registrationClosesAt: clock,
    tiers: { capWei: E("1").toString(), freshPoolCapWei: E("1").toString(), verifiedCapWei: E("1").toString(), freshMaxNonce: 0, freshMaxAgeHours: 168, settleHours: 72 },
    window: { delayAfterBuildSec: 5, lengthSec: 6 * 3600, lockSec: 60 },
  });
  const o = await deployLaunch(svc, slug, admin);
  await raw("evm_increaseTime", [10]);
  await raw("evm_mine", []);
  await syncClock();
  return o;
}
type O = Awaited<ReturnType<typeof launch>>;
const ask = async (slug: string, a: PrivateKeyAccount) => {
  await syncClock();
  return svc.permit(slug, a.address, await a.signMessage({ message: permitMessage(slug, a.address, 31337) }));
};
type Permit = Awaited<ReturnType<typeof ask>>;
/** Buys `wei` for real; false if the pool refused it. */
async function buy(o: O, a: PrivateKeyAccount, p: Permit, wei: bigint): Promise<boolean> {
  if (wei <= 0n) return false;
  const hash = await wc(a).writeContract({
    address: dep.kinRouter,
    abi: kinRouterAbi,
    functionName: "swapExactIn",
    args: [o.key, true, wei, 0n, { entityId: p.entityId, entityCap: BigInt(p.cap), proof: p.proof }, BigInt(o.windowEnd)],
    value: wei,
    gas: 600_000n,
  });
  return (await pub.waitForTransactionReceipt({ hash })).status === "success";
}
/** What the wallets really spent in the pool, read from the hook. */
const spentBy = async (o: O, ws: PrivateKeyAccount[]) => {
  let t = 0n;
  for (const w of ws) t += await pub.readContract({ address: dep.kinHook, abi: kinHookAbi, functionName: "buyerSpent", args: [o.poolId, w.address] });
  return t;
};
/** Ask for a limit, then buy as much as possible: the whole permit, else ever smaller amounts. */
async function grab(slug: string, o: O, a: PrivateKeyAccount) {
  const p = await ask(slug, a);
  const room = BigInt(p.buyerCap);
  for (const part of [100n, 50n, 10n, 1n]) if (await buy(o, a, p, (room * part) / 100n)) break;
  return p;
}

const results: { name: string; got: bigint; most: bigint; ok: boolean }[] = [];
const check = (name: string, got: bigint, most: bigint, least = 0n) => {
  results.push({ name, got, most, ok: got <= most && got >= least });
};

// ---------------------------------------------------------------- day 0: everyone's wallets, all with history
const exchange = acct(); // not on any list: recognised by its 10,000 transactions
await give(exchange, "9000");
await raw("anvil_setNonce", [exchange.address, "0x2710"]);
const bundler = acct();
await give(bundler, "500");
const topup = many(4);
const cex = many(12);
const viaPayers = many(3);
const viaChain = many(3);
const busy = many(3);
const prepared = many(3);
const [honest, friendPaid] = many(2) as [PrivateKeyAccount, PrivateKeyAccount];
const friend = acct();
const payers = many(6);
for (const w of [...topup, ...cex, ...viaPayers, ...viaChain, ...busy, ...prepared, honest, friendPaid]) {
  await send(exchange, w, "0.02");
  await send(w, w, "0"); // a transaction of its own: not a brand-new wallet
}
await give(friend, "5");
for (const w of busy) {
  await send(exchange, w, "50");
  await send(w, exchange, "49.99");
}
// ---------------------------------------------------------------- day 4: money set aside in good time
await days(4);
await send(exchange, honest, "1.5");
for (const w of prepared) await send(exchange, w, "1.5");
for (const p of payers) await send(bundler, p, "10");

// ---------------------------------------------------------------- day 8: launch day
await days(4);

{
  // 1. Get limits while the wallets look unrelated, then fund them all from one place.
  const o = await launch("top-up-after");
  const permits = [];
  for (const w of topup) permits.push(await ask("top-up-after", w));
  for (const w of topup) await send(bundler, w, "1.1");
  const landed = [];
  for (const [i, w] of topup.entries()) landed.push(await buy(o, w, permits[i]!, E("0.5")));
  check("fund the wallets after they got limits: buys on the old permits", landed.some(Boolean) ? E("1") : 0n, 0n);
  // Then ask again with the money in. Only one of them can have the bundler's money counted.
  for (const w of topup) await grab("top-up-after", o, w);
  check("  ... and asking again afterwards (4 wallets)", await spentBy(o, topup), E("1.06"));
}
{
  // 2. Straight from an exchange to 12 wallets.
  const o = await launch("exchange");
  for (const w of cex) await send(exchange, w, "1.1");
  for (const w of cex) await grab("exchange", o, w);
  check("withdraw from an exchange to 12 wallets", await spentBy(o, cex), E("1"));
  const one = await spentBy(o, [cex[0]!]);
  check("  ... one of them, from the shared pool", one, E("0.1"));
}
{
  // 3. One payment split so that no sender reaches 20%.
  const o = await launch("split-payers");
  for (const w of viaPayers) for (const p of payers) await send(p, w, "0.2");
  for (const w of viaPayers) await grab("split-payers", o, w);
  check("split every payment across 6 payers (3 wallets)", await spentBy(o, viaPayers), E("1"));
}
{
  // 4. A chain of throwaway wallets longer than the trace.
  const o = await launch("long-chain");
  for (const w of viaChain) {
    const hops = many(3);
    let from = bundler;
    for (const [i, h] of hops.entries()) {
      await send(from, h, (1.2 - i * 0.01).toFixed(2));
      from = h;
    }
    await send(from, w, "1.1");
  }
  for (const w of viaChain) await grab("long-chain", o, w);
  check("route through 3 throwaway wallets each (3 wallets)", await spentBy(o, viaChain), E("1"));
}
{
  // 5. Old, busy wallets whose past volume dwarfs the new money.
  const o = await launch("busy-wallets");
  for (const w of busy) await send(bundler, w, "1.1");
  for (const w of busy) await grab("busy-wallets", o, w);
  check("use old, busy wallets (3 wallets)", await spentBy(o, busy), E("1"));
}
{
  // 6. Honest buyers still get their full limit.
  const o = await launch("honest");
  await send(friend, friendPaid, "1.2");
  await grab("honest", o, honest);
  await grab("honest", o, friendPaid);
  check("honest: money held 4 days", await spentBy(o, [honest]), E("1"), E("1"));
  check("honest: paid today from their own older wallet", await spentBy(o, [friendPaid]), E("1"), E("1"));
}
{
  // 7. The known limit: separate money, parked in every wallet days ahead. Kin makes this cost capital and time.
  const o = await launch("prepared");
  for (const w of prepared) await grab("prepared", o, w);
  check("NOT STOPPED: full amount parked in each of 3 wallets for 4 days", await spentBy(o, prepared), E("3"), E("3"));
}

console.log("\nLimit per buyer 1 ETH, shared pool for new money 1 ETH\n");
for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${formatEther(r.got).padStart(6)} ETH (expected at most ${formatEther(r.most)})  ${r.name}`);
const bad = results.filter((r) => !r.ok);
console.log(bad.length ? `\n${bad.length} of ${results.length} checks failed` : `\nall ${results.length} checks as expected`);
process.exit(bad.length ? 1 : 0);
