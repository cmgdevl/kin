import { afterEach, describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { BlockscoutHistory, blockscoutSucceeded } from "../src/data/history";
import { resolveSentTx } from "../src/launch/onchain";

const W = getAddress("0x00000000000000000000000000000000000000aa");
const F = getAddress("0x00000000000000000000000000000000000000bb");
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("Blockscout history: failed transfers move nothing and never count as funding", () => {
  test("outcome fields", () => {
    expect(blockscoutSucceeded({ status: "ok", result: "success" })).toBe(true);
    expect(blockscoutSucceeded({})).toBe(true);
    expect(blockscoutSucceeded({ status: "error" })).toBe(false);
    expect(blockscoutSucceeded({ result: "Reverted" })).toBe(false);
    expect(blockscoutSucceeded({ success: false })).toBe(false);
    expect(blockscoutSucceeded({ error: "out of gas" })).toBe(false);
  });

  test("incomingNative drops reverted transactions and failed internal transfers", async () => {
    const item = (hash: string, extra: Record<string, unknown>) => ({
      hash: `0x${hash.padStart(64, "0")}`,
      from: { hash: F },
      to: { hash: W },
      value: "1000",
      block_number: 10,
      timestamp: "2026-11-01T00:00:00Z",
      ...extra,
    });
    globalThis.fetch = (async (url: string) => {
      const internal = String(url).includes("internal-transactions");
      const items = internal
        ? [item("3", { success: true }), item("4", { success: false, error: "Reverted" })]
        : [item("1", { status: "ok", result: "success" }), item("2", { status: "error", result: "Reverted" })];
      return new Response(JSON.stringify({ items, next_page_params: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const got = await new BlockscoutHistory("https://blockscout.example/api/v2").incomingNative(W, 0n, 100n, 10);
    expect(got.map((t) => t.txHash.slice(-1)).sort()).toEqual(["1", "3"]);
  });
});

describe("resolveSentTx: a sent deploy is resolved, never blindly redeployed", () => {
  const err = (name: string) => Object.assign(new Error(name), { name });
  const H = `0x${"ab".repeat(32)}` as const;
  test("mined", async () => {
    const pub = { getTransactionReceipt: async () => ({ status: "success", logs: [] }), getTransaction: async () => ({}) };
    expect((await resolveSentTx({ pub } as never, H)).state).toBe("mined");
  });
  test("still pending", async () => {
    const pub = {
      getTransactionReceipt: async () => {
        throw err("TransactionReceiptNotFoundError");
      },
      getTransaction: async () => ({}),
    };
    expect((await resolveSentTx({ pub } as never, H)).state).toBe("pending");
  });
  test("dropped", async () => {
    const pub = {
      getTransactionReceipt: async () => {
        throw err("TransactionReceiptNotFoundError");
      },
      getTransaction: async () => {
        throw err("TransactionNotFoundError");
      },
    };
    expect((await resolveSentTx({ pub } as never, H)).state).toBe("dropped");
  });
  test("an RPC error is rethrown, not read as dropped", async () => {
    const pub = {
      getTransactionReceipt: async () => {
        throw err("HttpRequestError");
      },
      getTransaction: async () => ({}),
    };
    await expect(resolveSentTx({ pub } as never, H)).rejects.toThrow("HttpRequestError");
  });
});
