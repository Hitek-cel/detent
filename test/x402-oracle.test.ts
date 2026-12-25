import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer, x402ResourceServer } from "@x402/hono";
import type { FacilitatorClient } from "@x402/core/server";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { x402Client } from "@x402/fetch";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { memoryJournal } from "../src/adapters/memory-journal.ts";
import { eip3009Oracle, detentX402, type X402Alarm } from "../src/x402/index.ts";

/**
 * "This authorization was used" is not "this seller was paid".
 *
 * The buyer owns the nonce. `cancelAuthorization` marks it used without moving
 * anything, and so does a second authorization signed over the same nonce that
 * pays someone else. Both leave `authorizationState` true. These tests run the
 * real SDK, the real bridge and the real `eip3009Oracle` over a simulated token
 * contract that emits the logs USDC emits, and let the buyer do each of them
 * between the facilitator's verify and its settle.
 */

if (!process.env.DETENT_TEST_VERBOSE) {
  const { warn, error } = console;
  const expected = (args: unknown[]) => typeof args[0] === "string" && args[0].startsWith("[x402]");
  console.warn = (...args: unknown[]) => (expected(args) ? undefined : warn(...args));
  console.error = (...args: unknown[]) => (expected(args) ? undefined : error(...args));
}

const NETWORK = "eip155:84532";
const SELLER = "0x000000000000000000000000000000000000dEaD";
const OTHER = "0x00000000000000000000000000000000000bEEF0";
const PRICE = 10_000n;
const STALE = 120_000;
const USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
const CANCELED = "0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const hex = (n: number | bigint) => "0x" + n.toString(16);
const word = (h: string) => "0x" + h.slice(2).toLowerCase().padStart(64, "0");

type Log = { address: string; topics: string[]; data: string; logIndex: string; transactionHash: string; blockNumber: string; removed: boolean };
type Move = { from: string; to: string; value: bigint };

/** A token contract behind a JSON-RPC endpoint. Two-second blocks, on a clock of its own. */
function tokenChain(clock: { now(): number }) {
  const GENESIS = clock.now() - 200_000_000;
  const c = {
    /** How far this node's head is behind real time. */
    lagMs: 0,
    down: false,
    logsDown: false,
    used: new Map<string, number>(),
    txs: [] as { hash: string; block: number; logs: Log[] }[],
    asset: "",
    head: () => Math.floor((clock.now() - c.lagMs - GENESIS) / 2000),
    key: (payer: string, nonce: string) => `${payer}:${nonce}`.toLowerCase(),
    has: (payer: string, nonce: string) => c.used.has(c.key(payer, nonce)),
    mine(parts: { topics: string[]; data?: string }[]) {
      const block = Math.floor((clock.now() - GENESIS) / 2000);
      const hash = word(hex(0xabc000 + c.txs.length));
      const logs = parts.map((p, i) => ({
        address: c.asset, topics: p.topics, data: p.data ?? "0x", logIndex: hex(i), transactionHash: hash, blockNumber: hex(block), removed: false,
      }));
      c.txs.push({ hash, block, logs });
      return hash;
    },
    transferLog: (m: Move) => ({ topics: [TRANSFER, word(m.from), word(m.to)], data: word(hex(m.value)) }),
    /** transferWithAuthorization: marks the nonce, then moves the money. */
    pay(payer: string, nonce: string, m: Omit<Move, "from">, extra: { topics: string[]; data?: string }[] = []) {
      c.used.set(c.key(payer, nonce), Math.floor((clock.now() - GENESIS) / 2000));
      return c.mine([{ topics: [USED, word(payer), nonce.toLowerCase()] }, c.transferLog({ from: payer, ...m }), ...extra]);
    },
    /** cancelAuthorization: marks the nonce, moves nothing. */
    cancel(payer: string, nonce: string) {
      c.used.set(c.key(payer, nonce), Math.floor((clock.now() - GENESIS) / 2000));
      return c.mine([{ topics: [CANCELED, word(payer), nonce.toLowerCase()] }]);
    },
  };
  const rpc = (async (_u: unknown, init?: RequestInit) => {
    if (c.down) throw new Error("rpc down");
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: any[] };
    const at = (tag: string) => (tag === "latest" ? c.head() : parseInt(tag, 16));
    let result: unknown = null;
    if (method === "eth_call") {
      const data = params[0].data as string;
      const block = c.used.get(c.key("0x" + data.slice(34, 74), "0x" + data.slice(74)));
      result = word(hex(block !== undefined && block <= at(params[1]) ? 1 : 0));
    } else if (method === "eth_getBlockByNumber") {
      const n = at(params[0]);
      result = { number: hex(n), timestamp: hex(Math.floor((GENESIS + n * 2000) / 1000)) };
    } else if (method === "eth_getLogs") {
      if (c.logsDown) throw new Error("logs down");
      const [lo, hi] = [parseInt(params[0].fromBlock, 16), parseInt(params[0].toBlock, 16)];
      const ok = (want: string | string[] | null, got = "") =>
        want === null || (Array.isArray(want) ? want : [want]).some((w) => w.toLowerCase() === got.toLowerCase());
      result = c.txs.filter((t) => t.block >= lo && t.block <= hi).flatMap((t) => t.logs)
        .filter((l) => (params[0].topics as (string | string[] | null)[]).every((w, i) => ok(w, l.topics[i])));
    } else if (method === "eth_getTransactionReceipt") {
      const t = c.txs.find((x) => x.hash === params[0]);
      result = t ? { status: "0x1", transactionHash: t.hash, logs: t.logs } : null;
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  }) as typeof fetch;
  return Object.assign(c, { rpc });
}

type Auth = { from: string; to: string; nonce: string; validBefore: string; value: string };

function shop() {
  const clock = { t: Date.now(), now() { return this.t; }, advance(ms: number) { this.t += ms; } };
  const chain = tokenChain(clock);
  const journal = memoryJournal();
  const alarms: X402Alarm[] = [];
  const ctl = {
    handlerRuns: 0,
    settles: 0,
    /** What the buyer does while the handler is working. */
    during: undefined as ((auth: Auth) => void) | undefined,
    /** How the facilitator's settle goes, when it is not simply honest. */
    settle: undefined as ((auth: Auth) => Promise<never> | void) | undefined,
    last: undefined as Auth | undefined,
  };
  const facilitator: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }], extensions: [], signers: {} };
    },
    async verify(payload, requirements) {
      const auth = payload.payload.authorization as Auth;
      chain.asset = requirements.asset;
      ctl.last = auth;
      if (chain.has(auth.from, auth.nonce)) return { isValid: false, invalidReason: "nonce_already_used" };
      return { isValid: true, payer: auth.from };
    },
    async settle(payload, requirements) {
      ctl.settles++;
      const auth = payload.payload.authorization as Auth;
      const custom = ctl.settle?.(auth);
      if (custom) return custom;
      if (chain.has(auth.from, auth.nonce)) {
        return { success: false, errorReason: "nonce_already_used", transaction: "", network: requirements.network };
      }
      return { success: true, transaction: chain.pay(auth.from, auth.nonce, { to: auth.to, value: BigInt(auth.value) }), network: requirements.network, payer: auth.from };
    },
  };
  const server = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
  const detent = detentX402(server, {
    journal, clock, staleMs: STALE, onAlarm: (a) => alarms.push(a),
    oracle: eip3009Oracle({ rpcUrls: { [NETWORK]: "http://rpc.test" }, fetch: chain.rpc }),
  });
  const app = new Hono();
  app.use(paymentMiddlewareFromHTTPServer(detent.http(new x402HTTPResourceServer(server, {
    "GET /buy": { accepts: { scheme: "exact", price: "$0.01", network: NETWORK, payTo: SELLER }, description: "x", extensions: detent.declare() },
  }))));
  app.get("/buy", (c) => {
    ctl.handlerRuns++;
    if (ctl.last) ctl.during?.(ctl.last);
    return c.json({ secret: "the paid answer" });
  });
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
  const get = async (header?: string) => app.request("http://local.test/buy", { headers: header ? { "payment-signature": header } : {} });
  const sign = async () => {
    const required = decodePaymentRequiredHeader((await get()).headers.get("payment-required") ?? "");
    return encodePaymentSignatureHeader(await client.createPaymentPayload(required));
  };
  const state = async () => journal.snapshotAll()[0]?.state;
  return { clock, chain, detent, ctl, alarms, get, sign, state };
}

const MINUTES = 60_000;

/** The seller was not paid, so nothing may be released: now, on a retry, or by the sweep. */
async function neverReleased(s: ReturnType<typeof shop>, header: string) {
  const first = await s.get(header);
  assert.notEqual(first.status, 200, "released a paid response for nothing");
  assert.doesNotMatch(await first.text(), /paid answer/);
  s.clock.advance(STALE + 1);
  const retry = await s.get(header);
  assert.notEqual(retry.status, 200, "a retry released a paid response for nothing");
  await s.detent.sweep();
  s.clock.advance(20 * MINUTES);
  await s.detent.sweep();
  assert.notEqual(await s.state(), "delivered");
  assert.notEqual((await s.get(header)).status, 200);
}

test("oracle: a buyer who cancels the authorization mid-request does not get the response", async () => {
  const s = shop();
  const header = await s.sign();
  s.ctl.during = (a) => void s.chain.cancel(a.from, a.nonce);
  await neverReleased(s, header);
  assert.equal(await s.state(), "void", "the chain proves it was never paid, so the books close");
});

test("oracle: a buyer who spends the nonce on themselves does not get the response", async () => {
  const s = shop();
  const header = await s.sign();
  s.ctl.during = (a) => void s.chain.pay(a.from, a.nonce, { to: a.from, value: 0n });
  await neverReleased(s, header);
  assert.equal(await s.state(), "void");
});

test("oracle: paying the seller less than the price under the same nonce does not get the response", async () => {
  const s = shop();
  const header = await s.sign();
  s.ctl.during = (a) => void s.chain.pay(a.from, a.nonce, { to: SELLER, value: 1n });
  await neverReleased(s, header);
});

test("oracle: another payment to the seller in the same transaction is not mistaken for this one", async () => {
  const s = shop();
  const header = await s.sign();
  s.ctl.during = (a) =>
    void s.chain.pay(a.from, a.nonce, { to: OTHER, value: PRICE }, [s.chain.transferLog({ from: a.from, to: SELLER, value: PRICE })]);
  await neverReleased(s, header);
});

test("oracle: cancelling after the deadline does not get the response either", async () => {
  const s = shop();
  const header = await s.sign();
  s.ctl.settle = async () => { throw new Error("facilitator unreachable"); };
  assert.equal((await s.get(header)).status, 409);
  s.clock.advance(6 * MINUTES);
  const a = s.ctl.last!;
  s.chain.cancel(a.from, a.nonce);
  s.clock.advance(MINUTES);
  await s.detent.sweep();
  assert.equal(await s.state(), "void");
});

// ── the honest cases still work ───────────────────────────────────────────

/** The settle lands and its answer is lost. */
const landsSilently = (s: ReturnType<typeof shop>) => async (a: Auth): Promise<never> => {
  s.chain.pay(a.from, a.nonce, { to: a.to, value: BigInt(a.value) });
  throw new Error("facilitator timed out");
};

test("oracle: a settle that landed and lost its answer still delivers", async () => {
  const s = shop();
  const header = await s.sign();
  s.ctl.settle = landsSilently(s);
  const res = await s.get(header);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { secret: "the paid answer" });
  assert.equal(await s.state(), "delivered");
  assert.equal((await s.detent.sweep()).length, 0);
});

test("oracle: a node that lags behind cannot make a paid payment look void", async () => {
  const s = shop();
  const header = await s.sign();
  s.chain.lagMs = 10 * MINUTES;
  s.ctl.settle = landsSilently(s);
  assert.equal((await s.get(header)).status, 409, "the node has not seen the block yet");

  // Well past the deadline by our clock, but not by this node's.
  s.clock.advance(8 * MINUTES);
  await s.detent.sweep();
  assert.equal(await s.state(), "settling", "voiding here would hide a real charge");
  s.chain.lagMs = 0;
  await s.detent.sweep();
  assert.equal(await s.state(), "delivered");
  assert.equal((await s.get(header)).status, 200);
});

test("oracle: used, but no way to see what it paid for — nothing is released, and it can be recovered later", async () => {
  const s = shop();
  const header = await s.sign();
  s.chain.logsDown = true;
  s.ctl.settle = landsSilently(s);
  assert.equal((await s.get(header)).status, 409);
  s.clock.advance(20 * MINUTES);
  await s.detent.sweep();
  assert.equal(await s.state(), "stuck");
  assert.ok(s.alarms.some((a) => a.kind === "stuck"));
  const id = s.alarms.find((a) => a.kind === "stuck")!.invoiceId!;
  assert.equal(await s.detent.recover(id), "stuck", "still unreadable: still stuck");

  s.chain.logsDown = false;
  assert.equal(await s.detent.recover(id), "delivered");
  const late = await s.get(header);
  assert.equal(late.status, 200, "the buyer finally collects what it paid for");
  assert.equal(s.ctl.handlerRuns, 1);
  assert.equal(s.chain.txs.length, 1, "charged once");
});

test("stuck: an operator can close it by hand, one way, once", async () => {
  const stuck = async () => {
    const s = shop();
    const header = await s.sign();
    s.chain.logsDown = true;
    s.ctl.settle = landsSilently(s);
    await s.get(header);
    s.clock.advance(20 * MINUTES);
    await s.detent.sweep();
    return { s, header, id: s.alarms.find((a) => a.kind === "stuck")!.invoiceId! };
  };
  const paid = await stuck();
  await assert.rejects(paid.s.detent.resolveStuck(paid.id, { paid: true, transaction: "" }), /needs the transaction/);
  assert.equal(await paid.s.detent.resolveStuck(paid.id, { paid: true, transaction: "0xabc" }), "delivered");
  assert.equal((await paid.s.get(paid.header)).status, 200);
  await assert.rejects(paid.s.detent.resolveStuck(paid.id, { paid: false }), /Only a stuck payment/);

  const unpaid = await stuck();
  assert.equal(await unpaid.s.detent.resolveStuck(unpaid.id, { paid: false }), "void");
  assert.notEqual((await unpaid.s.get(unpaid.header)).status, 200);
});
