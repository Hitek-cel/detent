import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { PGlite } from "@electric-sql/pglite";
import { paymentMiddleware, paymentMiddlewareFromHTTPServer, x402HTTPResourceServer, x402ResourceServer } from "@x402/hono";
import type { FacilitatorClient } from "@x402/core/server";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import {
  PAYMENT_IDENTIFIER,
  appendPaymentIdentifierToExtensions,
  declarePaymentIdentifierExtension,
} from "@x402/extensions/payment-identifier";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { sha256Hex } from "../src/crypto.ts";
import { memoryJournal } from "../src/adapters/memory-journal.ts";
import { migrate, postgresJournal, type SqlClient, type SqlExecutor } from "../src/adapters/postgres-journal.ts";
import { ledgerFacilitator } from "../src/adapters/ledger-facilitator.ts";
import { Detent } from "../src/gate.ts";
import { auditChain, hmacSigner } from "../src/receipt.ts";
import type { Journal } from "../src/ports.ts";
import type { State } from "../src/states.ts";
import { eip3009Oracle, detentX402, type SettlementOracle, type SettlementProbe, type X402Alarm } from "../src/x402/index.ts";

/**
 * The bridge, driven by the official x402 SDK on both sides: `@x402/fetch`
 * signs real EIP-3009 payments, `@x402/hono` serves them, and the only fake is
 * the chain. Nothing here calls a Detent hook directly — every assertion is
 * about what the SDK does once the hooks are installed, because that is the
 * only behaviour a seller ever gets.
 */

// Several tests break things on purpose, and the SDK and Hono log what broke.
// Those lines are expected; they are hidden unless DETENT_TEST_VERBOSE is set.
if (!process.env.DETENT_TEST_VERBOSE) {
  const { warn, error } = console;
  const expected = (args: unknown[]) =>
    (typeof args[0] === "string" && args[0].startsWith("[x402]")) ||
    (args[0] instanceof Error && args[0].message === "handler exploded");
  console.warn = (...args: unknown[]) => (expected(args) ? undefined : warn(...args));
  console.error = (...args: unknown[]) => (expected(args) ? undefined : error(...args));
}

const NETWORK = "eip155:84532";
const URL_ = "http://local.test/buy";
const SELLER = "0x000000000000000000000000000000000000dEaD";
const SECRET = "x402-bridge-test-secret-long-enough";
const STALE = 120_000;

type Fault =
  | "none"
  | "lands_then_reports_failure"
  | "lands_then_throws"
  | "fails_clean"
  | "lands_then_hangs"
  | "hangs_without_landing";

/** The one fake: a token contract that remembers which authorizations were used. */
function makeChain() {
  const used = new Map<string, string>();
  const key = (payer: string, nonce: string) => `${payer.toLowerCase()}:${nonce.toLowerCase()}`;
  return {
    use: (payer: string, nonce: string) => used.set(key(payer, nonce), `0xtx${used.size + 1}`),
    has: (payer: string, nonce: string) => used.has(key(payer, nonce)),
    /** The transaction that used this authorization, as a block explorer would show it. */
    txOf: (payer: string, nonce: string) => used.get(key(payer, nonce)) ?? null,
    get size() {
      return used.size;
    },
  };
}
type Chain = ReturnType<typeof makeChain>;

function makeClock() {
  return {
    t: Date.now(),
    now() {
      return this.t;
    },
    advance(ms: number) {
      this.t += ms;
    },
  };
}
type TestClock = ReturnType<typeof makeClock>;

type Auth = { from: string; nonce: string; validBefore: string };
const authOf = (payload: { payload: Record<string, unknown> }) => (payload.payload.authorization ?? payload.payload.sealed) as Auth;

/** One server process: its own SDK objects, handler and bridge, over a journal and chain that outlive it. */
function instance(shared: { journal: Journal; chain: Chain; clock: TestClock }, opts: { oracle?: boolean | "unreachable"; findTx?: boolean | "throws"; flow?: string; pid?: boolean; token?: boolean; replayWindowMs?: number; schemes?: string[]; conform?: boolean; bindBody?: boolean } = {}) {
  const { journal, chain, clock } = shared;
  const calls = { verify: 0, settle: 0 };
  const control = { fault: "none" as Fault, handlerRuns: 0, hold: undefined as Promise<void> | undefined };
  const alarms: X402Alarm[] = [];

  const facilitator: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }], extensions: [], signers: {} };
    },
    async verify(payload) {
      calls.verify++;
      const auth = authOf(payload);
      if (chain.has(auth.from, auth.nonce)) return { isValid: false, invalidReason: "nonce_already_used" };
      if (clock.now() >= Number(auth.validBefore) * 1000) return { isValid: false, invalidReason: "authorization_expired" };
      return { isValid: true, payer: auth.from };
    },
    async settle(payload, requirements) {
      calls.settle++;
      const auth = authOf(payload);
      const failed = (errorReason: string) => ({ success: false, errorReason, transaction: "", network: requirements.network });
      if (chain.has(auth.from, auth.nonce)) return failed("nonce_already_used");
      if (control.fault === "fails_clean") return failed("insufficient_funds");
      if (control.fault === "hangs_without_landing") return new Promise(() => {});
      chain.use(auth.from, auth.nonce);
      if (control.fault === "lands_then_reports_failure") return failed("unexpected_settle_error");
      if (control.fault === "lands_then_throws") throw new Error("facilitator timed out");
      if (control.fault === "lands_then_hangs") return new Promise(() => {});
      return { success: true, transaction: chain.txOf(auth.from, auth.nonce) ?? "", network: requirements.network, payer: auth.from };
    },
  };

  const server = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
  const probes: SettlementProbe[] = [];
  const oracle: SettlementOracle =
    opts.oracle === "unreachable"
      ? async () => Promise.reject(new Error("rail unreachable"))
      : async (probe) => (chain.has(probe.payer, probe.nonce) ? "settled" : "unsettled");
  if (opts.findTx === "throws") oracle.findTransaction = async () => Promise.reject(new Error("rpc down"));
  else if (opts.findTx !== false) oracle.findTransaction = async (probe) => (probes.push(probe), chain.txOf(probe.payer, probe.nonce));
  const detent = detentX402(server, {
    journal,
    clock,
    signer: hmacSigner(SECRET),
    staleMs: STALE,
    onAlarm: (a) => alarms.push(a),
    ...(opts.oracle === false ? {} : { oracle }),
    ...(opts.replayWindowMs !== undefined ? { replayWindowMs: opts.replayWindowMs } : {}),
    ...(opts.schemes ? { schemes: opts.schemes } : {}),
    ...(opts.bindBody ? { bindBody: true } : {}),
  });

  const app = new Hono();
  const routes: Parameters<typeof paymentMiddleware>[0] = {
    "POST /buy": {
      accepts: {
        scheme: "exact",
        price: "$0.01",
        network: NETWORK,
        payTo: SELLER,
        ...(opts.flow ? { extra: { paymentFlow: opts.flow } } : {}),
      },
      description: "one answer",
      extensions: {
        ...(opts.token === false ? {} : detent.declare()),
        ...(opts.pid ? { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension() } : {}),
      },
    },
  };
  // `conform`: the server wrapped by detent.http(), which answers an in-flight
  // payment 409 as the x402 recovery spec requires. Otherwise the stock wiring.
  app.use(
    opts.conform
      ? paymentMiddlewareFromHTTPServer(detent.http(new x402HTTPResourceServer(server, routes)))
      : paymentMiddleware(routes, server),
  );
  app.post("/buy", async (c) => {
    control.handlerRuns++;
    const run = control.handlerRuns;
    const body = (await c.req.json().catch(() => ({}))) as { q?: string; fail?: boolean; boom?: boolean; plain?: boolean };
    if (control.hold) await control.hold;
    if (body.boom) throw new Error("handler exploded");
    if (body.fail) return c.json({ error: "could not produce" }, 500);
    if (body.plain) return c.text("just text");
    return c.json({ answer: `answer to ${body.q ?? "?"}`, run });
  });

  return { app, detent, calls, control, alarms, probes };
}
type Instance = ReturnType<typeof instance>;

function world(opts: Parameters<typeof instance>[1] = {}, journal: Journal = memoryJournal()) {
  const shared = { journal, chain: makeChain(), clock: makeClock() };
  const a = instance(shared, opts);
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
  return { ...shared, ...a, a, client, boot: () => instance(shared, opts) };
}
type World = ReturnType<typeof world>;

const post = (app: Instance["app"], body: unknown, header?: string, url = URL_) =>
  Promise.resolve(
    app.request(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(header ? { "payment-signature": header } : {}) },
        body: JSON.stringify(body),
      }),
    ),
  );

/** Ask for the price, sign it with the official client, and return the header a retry would resend. */
async function sign(w: Pick<World, "app" | "client">, body: unknown, pid?: string): Promise<string> {
  const unpaid = await post(w.app, body);
  assert.equal(unpaid.status, 402);
  const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required") ?? "");
  const payload = await w.client.createPaymentPayload(required);
  if (pid) {
    payload.extensions = appendPaymentIdentifierToExtensions(structuredClone(required.extensions ?? {}), pid);
  }
  return encodePaymentSignatureHeader(payload);
}

const reasonOf = (res: Response): string | undefined =>
  decodePaymentRequiredHeader(res.headers.get("payment-required") ?? "").error;

async function states(journal: Journal, w: { detent: Instance["detent"] }): Promise<State[]> {
  void w;
  const all = (journal as ReturnType<typeof memoryJournal>).snapshotAll();
  return all.map((s) => s.state);
}

const tick = () => new Promise<void>((r) => setImmediate(r));

// ── the done-test ─────────────────────────────────────────────────────────

test("x402: the official client pays an official server through Detent — 402, pay, 200", async () => {
  const w = world();
  const pay = wrapFetchWithPayment((input, init) => Promise.resolve(w.app.request(new Request(input as string, init))), w.client);

  const res = await pay(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: "life" }) });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { answer: "answer to life", run: 1 });
  const settled = decodePaymentResponseHeader(res.headers.get("payment-response") ?? "");
  assert.equal(settled.success, true);
  assert.equal(settled.transaction, "0xtx1");

  assert.deepEqual(await states(w.journal, w), ["delivered"]);
  assert.deepEqual(w.calls, { verify: 1, settle: 1 });
  assert.equal(w.chain.size, 1);

  const chain = await w.detent.chain();
  assert.equal(chain.length, 1);
  assert.equal(chain[0]?.receipt.outcome, "delivered");
  assert.equal(chain[0]?.receipt.chargedMicros, 10_000);
  assert.equal(chain[0]?.receipt.settlementRef, "0xtx1");
  assert.equal(auditChain(chain, hmacSigner(SECRET)), -1);
});

// ── replay: the lost response ─────────────────────────────────────────────

test("x402: a retry of a settled payment gets the stored response back, not a second charge", async () => {
  const w = world();
  const header = await sign(w, { q: "a" });
  const first = await post(w.app, { q: "a" }, header);
  assert.equal(first.status, 200);
  const firstBody = await first.json();

  // The response was lost on the way; the client sends the same payment again.
  const again = await post(w.app, { q: "a" }, header);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), firstBody);
  assert.equal(
    decodePaymentResponseHeader(again.headers.get("payment-response") ?? "").transaction,
    "0xtx1",
    "the replay carries the original settlement",
  );

  assert.equal(w.control.handlerRuns, 1, "the handler must not run twice");
  assert.deepEqual(w.calls, { verify: 1, settle: 1 }, "the facilitator must not be asked again");
  assert.equal(w.chain.size, 1);
});

test("x402: a settled payment cannot be replayed against a different request", async () => {
  const w = world();
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);

  const other = await post(w.app, { q: "a" }, header, `${URL_}?variant=2`);
  assert.equal(other.status, 402);
  assert.equal(reasonOf(other), "payment_already_used");
  assert.equal(w.control.handlerRuns, 1);
});

test("x402: replay closes with its window, and can be turned off", async () => {
  const w = world();
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  w.clock.advance(600_001);
  const late = await post(w.app, { q: "a" }, header);
  assert.equal(late.status, 402);
  assert.equal(reasonOf(late), "payment_already_used");

  const off = world({ replayWindowMs: 0 });
  const h2 = await sign(off, { q: "a" });
  assert.equal((await post(off.app, { q: "a" }, h2)).status, 200);
  assert.equal(reasonOf(await post(off.app, { q: "a" }, h2)), "payment_already_used");
  assert.equal(off.control.handlerRuns, 1);
});

test("x402: a response that cannot be replayed is still settled once and never re-run", async () => {
  const w = world();
  const header = await sign(w, { plain: true });
  const first = await post(w.app, { plain: true }, header);
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "just text");

  const again = await post(w.app, { plain: true }, header);
  assert.equal(again.status, 402);
  assert.equal(reasonOf(again), "payment_already_used");
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.chain.size, 1);
});

// ── replay is not a free copy ─────────────────────────────────────────────

test("x402: a settled payment rebuilt from public chain data cannot collect the response", async () => {
  const w = world();
  const header = await sign(w, { q: "secret" });
  assert.equal((await post(w.app, { q: "secret" }, header)).status, 200);

  // Everything in a settled EIP-3009 payment is in the settlement transaction's
  // calldata. An observer can rebuild all of it — except the replay token.
  const rebuilt = decodePaymentSignatureHeader(header);
  const forgeries = [
    { ...rebuilt, extensions: {} },
    { ...rebuilt, extensions: { detent: { info: { version: 1, token: "0".repeat(32) } } } },
    { ...rebuilt, extensions: { detent: { info: { version: 1 } } } },
  ];
  for (const forged of forgeries) {
    const res = await post(w.app, { q: "secret" }, encodePaymentSignatureHeader(forged));
    assert.equal(res.status, 402);
    assert.equal(reasonOf(res), "payment_already_used");
    assert.doesNotMatch(await res.text(), /answer to secret/);
  }
  assert.equal(w.control.handlerRuns, 1);

  // The buyer, who holds the token, still can.
  assert.equal((await post(w.app, { q: "secret" }, header)).status, 200);
});

test("x402: on a route that does not declare the detent extension, a settled payment is simply spent", async () => {
  const w = world({ token: false });
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  const again = await post(w.app, { q: "a" }, header);
  assert.equal(again.status, 402);
  assert.equal(reasonOf(again), "payment_already_used");
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.chain.size, 1);
});

// ── concurrency ───────────────────────────────────────────────────────────

test("x402: three concurrent copies of one payment run the handler once and settle once", async () => {
  const w = world();
  const header = await sign(w, { q: "a" });

  let release!: () => void;
  w.control.hold = new Promise<void>((r) => (release = r));
  const copies = [post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header)];
  for (let i = 0; i < 20; i++) await tick();
  release();
  const results = await Promise.all(copies);

  assert.deepEqual(results.map((r) => r.status).sort(), [200, 402, 402]);
  for (const r of results) if (r.status === 402) assert.equal(reasonOf(r), "payment_in_progress");
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.calls.settle, 1);
  assert.equal(w.chain.size, 1);
  assert.deepEqual(await states(w.journal, w), ["delivered"]);
});

// ── failure before any money moves ────────────────────────────────────────

test("x402: a handler that fails or throws charges nothing and closes the payment", async () => {
  for (const body of [{ fail: true }, { boom: true }]) {
    const w = world();
    const header = await sign(w, body);
    const res = await post(w.app, body, header);
    assert.equal(res.status, 500);
    assert.equal(w.chain.size, 0, "nothing may be charged");
    assert.equal(w.calls.settle, 0);
    assert.deepEqual(await states(w.journal, w), ["void"]);

    // The same signature is not a second chance to run the handler.
    const again = await post(w.app, body, header);
    assert.equal(again.status, 402);
    assert.equal(reasonOf(again), "payment_closed");
    assert.equal(w.control.handlerRuns, 1);
  }
});

test("x402: a payment the facilitator rejects never touches the journal", async () => {
  const w = world();
  const header = await sign(w, { q: "a" });
  w.clock.advance(400_000); // past validBefore
  const res = await post(w.app, { q: "a" }, header);
  assert.equal(res.status, 402);
  assert.equal(w.control.handlerRuns, 0);
  assert.deepEqual(await states(w.journal, w), [], "junk payments must not be able to fill the journal");
});

// ── never trust a failed settle ───────────────────────────────────────────

test("x402: a settle that moved money but reported failure still delivers", async () => {
  for (const fault of ["lands_then_reports_failure", "lands_then_throws"] as const) {
    const w = world();
    w.control.fault = fault;
    const header = await sign(w, { q: "a" });
    const res = await post(w.app, { q: "a" }, header);

    assert.equal(w.chain.size, 1, "the money really moved");
    assert.equal(res.status, 200, `${fault}: a charged caller must get the good`);
    assert.deepEqual(await res.json(), { answer: "answer to a", run: 1 });
    assert.deepEqual(await states(w.journal, w), ["delivered"]);
    assert.equal((await w.detent.chain()).length, 1);
  }
});

test("x402: a settle that failed with the payment still live waits, then voids once it cannot land", async () => {
  const w = world();
  w.control.fault = "fails_clean";
  const header = await sign(w, { q: "a" });
  const res = await post(w.app, { q: "a" }, header);

  assert.equal(res.status, 402);
  assert.equal(w.chain.size, 0);
  // Not void yet: the authorization is still valid, so a settle could still land.
  assert.deepEqual(await states(w.journal, w), ["settling"]);
  assert.equal(w.alarms.at(-1)?.kind, "settlement_unresolved");

  w.clock.advance(STALE + 1);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["settling"], "still live, so still waiting");

  w.clock.advance(400_000);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["void"]);
  assert.equal(w.chain.size, 0);
});

test("x402: a retry of the same payment finishes an unresolved settle without re-running the handler", async () => {
  const w = world();
  w.control.fault = "fails_clean";
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 402);

  // Too soon: the first attempt may still be in flight.
  const early = await post(w.app, { q: "a" }, header);
  assert.equal(reasonOf(early), "payment_in_progress");

  w.control.fault = "none";
  w.clock.advance(STALE + 1);
  const retry = await post(w.app, { q: "a" }, header);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 });
  assert.equal(w.control.handlerRuns, 1, "the stored response is delivered; the handler does not run again");
  assert.equal(w.chain.size, 1);
  assert.deepEqual(await states(w.journal, w), ["delivered"]);
});

test("x402: with no oracle, an unresolved settle that expires is stuck and alarmed, never guessed", async () => {
  const w = world({ oracle: false });
  w.control.fault = "lands_then_throws";
  const header = await sign(w, { q: "a" });
  const res = await post(w.app, { q: "a" }, header);
  assert.equal(res.status, 402, "without an oracle the bridge cannot contradict the facilitator");
  assert.deepEqual(await states(w.journal, w), ["settling"]);

  w.clock.advance(500_000);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["stuck"]);
  assert.equal(w.alarms.at(-1)?.kind, "stuck");
  // The purchase stays blocked: a retry is told the outcome is unknown, not that it is closed.
  assert.equal(reasonOf(await post(w.app, { q: "a" }, header)), "payment_unresolved");
});

// ── crashes ───────────────────────────────────────────────────────────────

test("x402: a crash after the money moved is recovered by the next process on retry", async () => {
  const w = world();
  w.control.fault = "lands_then_hangs"; // the process dies waiting for the facilitator
  const header = await sign(w, { q: "a" });
  void post(w.app, { q: "a" }, header); // never returns
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(w.chain.size, 1, "the caller has been charged");
  assert.deepEqual(await states(w.journal, w), ["settling"]);

  const b = w.boot(); // a new process over the same journal
  w.clock.advance(STALE + 1);
  const retry = await post(b.app, { q: "a" }, header);

  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 });
  assert.equal(b.control.handlerRuns, 0, "the new process delivers what the dead one produced");
  assert.deepEqual(b.calls, { verify: 0, settle: 0 });
  assert.equal(w.chain.size, 1, "charged exactly once");
  assert.deepEqual(await states(w.journal, w), ["delivered"]);
});

test("x402: a crash after the money moved is recovered by the sweep with no retry at all", async () => {
  const w = world();
  w.control.fault = "lands_then_hangs";
  const header = await sign(w, { q: "a" });
  void post(w.app, { q: "a" }, header);
  for (let i = 0; i < 20; i++) await tick();

  const b = w.boot();
  assert.deepEqual(await b.detent.sweep(), [], "a fresh claim is left alone");
  w.clock.advance(STALE + 1);
  assert.deepEqual((await b.detent.sweep()).map((r) => r.state), ["delivered"]);
  assert.equal((await b.detent.chain()).length, 1, "and it is receipted");

  // The facilitator's reply died with the process; the oracle found the transaction.
  assert.equal((await b.detent.chain())[0]?.receipt.settlementRef, "0xtx1");
  const delivered = (w.journal as ReturnType<typeof memoryJournal>).snapshotAll()[0]?.entries.find((e) => e.state === "delivered");
  assert.equal(delivered?.evidence.reference, "0xtx1", "the report can link it");
  assert.equal(delivered?.evidence.recovered, true);

  // The good is still there for the caller to collect.
  const collect = await post(b.app, { q: "a" }, header);
  assert.equal(collect.status, 200);
  assert.deepEqual(await collect.json(), { answer: "answer to a", run: 1 });
});

test("x402: a recovered payment whose transaction cannot be found is still delivered, with no reference", async () => {
  for (const find of [false, "throws"] as const) {
    const w = world({ findTx: find });
    w.control.fault = "lands_then_hangs";
    const header = await sign(w, { q: "a" });
    void post(w.app, { q: "a" }, header);
    for (let i = 0; i < 20; i++) await tick();

    const b = w.boot();
    w.clock.advance(STALE + 1);
    assert.deepEqual((await b.detent.sweep()).map((r) => r.state), ["delivered"], `${find}: the outcome never depends on the lookup`);
    assert.equal((await b.detent.chain())[0]?.receipt.settlementRef, null);
    assert.equal(w.chain.size, 1);
  }
});

test("x402: a crash mid-handler charges nothing and the sweep closes the claim", async () => {
  const w = world();
  w.control.hold = new Promise(() => {}); // the process dies inside the handler
  const header = await sign(w, { q: "a" });
  void post(w.app, { q: "a" }, header);
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(await states(w.journal, w), ["producing"]);

  const b = w.boot();
  w.clock.advance(STALE + 1);
  assert.deepEqual((await b.detent.sweep()).map((r) => r.state), ["void"]);
  assert.equal(w.chain.size, 0);
  assert.equal(reasonOf(await post(b.app, { q: "a" }, header)), "payment_closed");
});

test("x402: a worker the sweep gave up on fails closed when it finally tries to settle", async () => {
  const w = world();
  let release!: () => void;
  w.control.hold = new Promise<void>((r) => (release = r));
  const header = await sign(w, { q: "a" });
  const slow = post(w.app, { q: "a" }, header);
  for (let i = 0; i < 20; i++) await tick();

  w.clock.advance(STALE + 1);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["void"]);

  release();
  const res = await slow;
  assert.equal(res.status, 402, "the late worker must not settle a payment that was closed under it");
  assert.equal(w.calls.settle, 0);
  assert.equal(w.chain.size, 0);
});

// ── crash injection at every journal write ────────────────────────────────

/**
 * A process that dies at its Nth journal write. `after` means the write
 * reached the disk and the process died before it could act on it; `before`
 * means it died first. Either way that process never does anything again.
 */
function dying(inner: Journal, at: number, when: "before" | "after"): Journal {
  let writes = 0;
  let dead = false;
  const never = <R>() => new Promise<R>(() => {});
  const write = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      if (dead) return never<R>();
      writes++;
      if (writes === at) {
        dead = true;
        if (when === "after") await fn(...a);
        return never<R>();
      }
      return fn(...a);
    };
  const read = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => (dead ? never<R>() : fn(...a));
  return {
    ...inner,
    open: write(inner.open),
    append: write(inner.append),
    putResult: write(inner.putResult),
    appendReceipt: write(inner.appendReceipt),
    get: read(inner.get),
    getResult: read(inner.getResult),
    readChain: read(inner.readChain),
  };
}

test("x402 crash matrix: die at every journal write — charged if and only if the good is collectable", async () => {
  const body = { q: "a" };
  const WRITES = 7; // open, producing, response, settling, settlement, delivered, receipt
  const faults: Fault[] = ["none", "hangs_without_landing", "lands_then_hangs"];
  let cases = 0;
  const outcomes = { charged: 0, uncharged: 0 };
  const rows: Record<string, unknown>[] = [];

  for (const fault of faults) {
    for (let at = 1; at <= WRITES + 1; at++) {
      for (const when of ["before", "after"] as const) {
        const label = `fault=${fault} write=${at} ${when}`;
        const inner = memoryJournal();
        const chain = makeChain();
        const clock = makeClock();
        const a = instance({ journal: dying(inner, at, when), chain, clock });
        const b = instance({ journal: inner, chain, clock });
        const client = new x402Client();
        registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
        const header = await sign({ app: b.app, client }, body);

        a.control.fault = fault;
        const first = await Promise.race([
          post(a.app, body, header),
          (async () => {
            for (let i = 0; i < 40; i++) await tick();
            return undefined;
          })(),
        ]);

        // The next process: a sweep, the client's retry, then time passes and both happen again.
        const seenGood: boolean[] = [first?.status === 200];
        for (const wait of [STALE + 1, 400_000]) {
          clock.advance(wait);
          await b.detent.sweep();
          const retry = await post(b.app, body, header);
          if (retry.status === 200) assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 }, label);
          seenGood.push(retry.status === 200);
        }

        const charged = chain.size === 1;
        assert.ok(chain.size <= 1, `${label}: charged twice`);
        assert.ok(a.control.handlerRuns + b.control.handlerRuns <= 1, `${label}: handler ran twice`);
        assert.equal(seenGood.includes(true), charged, `${label}: charged=${charged} but good collected=${seenGood}`);

        const final = inner.snapshotAll().map((s) => s.state);
        for (const state of final) {
          assert.ok(["delivered", "void"].includes(state), `${label}: left in ${state}`);
        }
        if (charged) {
          const receipts = await b.detent.chain();
          assert.equal(receipts.length, 1, `${label}: a charged payment must end with exactly one receipt`);
          assert.equal(auditChain(receipts, hmacSigner(SECRET)), -1, label);
        }
        outcomes[charged ? "charged" : "uncharged"]++;
        rows.push({ fault, write: at, when, firstStatus: first?.status ?? "no response", collectedOn: seenGood.indexOf(true), charged, final: final.join(",") });
        cases++;
      }
    }
  }
  assert.equal(cases, faults.length * (WRITES + 1) * 2);
  // Both sides of the "if and only if" must actually have been exercised.
  assert.ok(outcomes.charged >= 10 && outcomes.uncharged >= 10, JSON.stringify(outcomes));
  if (process.env.DETENT_TEST_VERBOSE) {
    console.log("crash matrix outcomes", outcomes);
    for (const r of rows) console.log("CRASHROW " + JSON.stringify(r));
  }
});

test("x402: a recorded successful settle is delivered after a crash even when the chain cannot be read", async () => {
  // Found by the control-12 vectors: the process died after writing the
  // facilitator's success and before marking the payment delivered.
  const body = { q: "a" };
  const inner = memoryJournal();
  const chain = makeChain();
  const clock = makeClock();
  const a = instance({ journal: dying(inner, 6, "before"), chain, clock });
  const b = instance({ journal: inner, chain, clock }, { oracle: "unreachable" });
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
  const header = await sign({ app: b.app, client }, body);
  void post(a.app, body, header);
  for (let i = 0; i < 40; i++) await tick();
  assert.equal(chain.size, 1, "the caller has paid");

  clock.advance(STALE + 1);
  assert.deepEqual((await b.detent.sweep()).map((r) => r.state), ["delivered"], "no chain read needed");
  assert.equal(b.alarms.some((x) => x.kind === "stuck"), false);
  const retry = await post(b.app, body, header);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 });
  assert.equal((await b.detent.chain())[0]?.receipt.settlementRef, "0xtx1");
});

test("x402: a claim that died right after opening goes stale like any other, not at the payment's deadline", async () => {
  // Found by the control-12 vectors: the opening entry carries the deadline,
  // so this claim used to hold the caller at 409 until the payment expired.
  const body = { q: "a" };
  const inner = memoryJournal();
  const chain = makeChain();
  const clock = makeClock();
  const a = instance({ journal: dying(inner, 1, "after"), chain, clock }, { conform: true });
  const b = instance({ journal: inner, chain, clock }, { conform: true });
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
  const header = await sign({ app: b.app, client }, body);
  void post(a.app, body, header);
  for (let i = 0; i < 40; i++) await tick();
  assert.deepEqual(inner.snapshotAll().map((s) => s.state), ["quoted"]);

  const fresh = await post(b.app, body, header);
  assert.equal(fresh.status, 409, "inside the stale window the claim is still honoured");
  clock.advance(STALE + 1);
  // The caller's retry closes it now. (The sweep finds it by its last entry's
  // time, which for this entry is the deadline, so the sweep still waits.)
  const retry = await post(b.app, body, header);
  assert.equal(retry.status, 402);
  assert.equal(reasonOf(retry), "payment_abandoned");
  assert.deepEqual(inner.snapshotAll().map((s) => s.state), ["void"]);
  assert.equal(chain.size, 0);
  assert.equal(a.control.handlerRuns + b.control.handlerRuns, 0);
});

// ── conformance vectors for the x402 recovery extension, control 12 ──────
//
// One vector per crash point, in the format proposed on x402-foundation/x402#3848:
// die before or after each journal write, restart later, retry the same payment.
// Run normally, this test checks the published file still matches what the code
// does; `npm run vectors` regenerates it. See conformance/README.md.

const VECTOR_FILE = new URL("../conformance/x402-recovery-control12.json", import.meta.url);
/** Detent's seven journal writes, in order, under the spec's fixed vocabulary. */
const JOURNAL_WRITES = ["claim", "staged", "response_saved", "settling", "settle_result", "delivered", "receipt"] as const;
const RESTART_AFTER_SECONDS = 180; // above staleMs (120 s here), so the claim timer is exercised

type Vector = {
  journalWrite: (typeof JOURNAL_WRITES)[number];
  boundary: "before" | "after";
  railOnRestart: "landed" | "not_landed" | "unreachable";
  restartAfterSeconds: number;
  expect: {
    handlerRuns: number;
    settleCalls: number;
    charges: number;
    retryStatus: number;
    retryReplaysStoredResponse: boolean;
    retryAfter: "present" | "absent";
    state: string;
    keyBlocked: boolean;
  };
};

async function crashVector(at: number, when: "before" | "after", opts: { fault?: Fault; unreachable?: boolean }): Promise<Vector> {
  const body = { q: "a" };
  const inner = memoryJournal();
  const chain = makeChain();
  const clock = makeClock();
  const a = instance({ journal: dying(inner, at, when), chain, clock }, { conform: true });
  const b = instance({ journal: inner, chain, clock }, { conform: true, ...(opts.unreachable ? { oracle: "unreachable" as const } : {}) });
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
  const header = await sign({ app: b.app, client }, body);

  // The first process takes the payment and dies at the chosen write (or hangs in the settle).
  a.control.fault = opts.fault ?? "none";
  await Promise.race([post(a.app, body, header), (async () => { for (let i = 0; i < 40; i++) await tick(); })()]);
  const landed = chain.size === 1;

  // The restart: a sweep, then the caller retries the same payment.
  clock.advance(RESTART_AFTER_SECONDS * 1000);
  await b.detent.sweep();
  const runsBefore = b.control.handlerRuns;
  const retry = await post(b.app, body, header);
  const replayed = retry.status === 200 && b.control.handlerRuns === runsBefore;
  if (retry.status === 200) assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 });

  // Then the payment's own deadline passes and reconciliation finishes.
  clock.advance(400_000);
  await b.detent.sweep();
  const late = await post(b.app, body, header);
  const states = inner.snapshotAll().map((s) => s.state);
  assert.equal(states.length, 1, "one payment, one record");

  return {
    journalWrite: JOURNAL_WRITES[at - 1]!,
    boundary: when,
    railOnRestart: opts.unreachable ? "unreachable" : landed ? "landed" : "not_landed",
    restartAfterSeconds: RESTART_AFTER_SECONDS,
    expect: {
      handlerRuns: a.control.handlerRuns + b.control.handlerRuns,
      settleCalls: a.calls.settle + b.calls.settle,
      charges: chain.size,
      retryStatus: retry.status,
      retryReplaysStoredResponse: replayed,
      retryAfter: retry.headers.has("retry-after") ? "present" : "absent",
      state: states[0]!,
      // Blocked: the key cannot be used for new paid work. Only `void` frees it.
      keyBlocked: late.status !== 402,
    },
  };
}

test("x402 recovery control 12: the published crash vectors match what Detent does", async () => {
  const vectors: Vector[] = [];
  for (let at = 1; at <= JOURNAL_WRITES.length; at++) {
    for (const when of ["before", "after"] as const) {
      vectors.push(await crashVector(at, when, {}));
      vectors.push(await crashVector(at, when, { unreachable: true }));
    }
  }
  // The settle went out and never came back, and the payment did not land. (Dying
  // before that write with a working facilitator is the "landed" case above.)
  vectors.push(await crashVector(5, "before", { fault: "hangs_without_landing" }));

  // The invariants every row must hold, whatever the file says.
  for (const v of vectors) {
    const id = `${v.journalWrite}/${v.boundary}/${v.railOnRestart}`;
    assert.ok(v.expect.charges <= 1 && v.expect.handlerRuns <= 1, `${id}: double charge or double run`);
    // A fresh 402 is honest only once nothing moved and the key is free (§5.1(7): `void`).
    if (v.expect.retryStatus === 402) {
      assert.ok(v.expect.charges === 0 && v.expect.state === "void" && !v.expect.keyBlocked, `${id}: a fresh 402 while money may have moved`);
    }
    if (v.expect.state === "stuck") {
      assert.equal(v.expect.keyBlocked, true, id);
    } else if (v.expect.charges === 1) {
      assert.equal(v.expect.state, "delivered", `${id}: charged but not delivered`);
    } else {
      assert.notEqual(v.expect.state, "delivered", `${id}: delivered without a charge`);
    }
  }
  const keys = vectors.map((v) => `${v.journalWrite}/${v.boundary}/${v.railOnRestart}`);
  assert.equal(new Set(keys).size, keys.length, "one vector per (write, boundary, rail)");

  if (process.env.DETENT_WRITE_VECTORS) {
    mkdirSync(new URL("../conformance/", import.meta.url), { recursive: true });
    writeFileSync(VECTOR_FILE, JSON.stringify(vectors, null, 2) + "\n");
  }
  assert.deepEqual(vectors, JSON.parse(readFileSync(VECTOR_FILE, "utf8")), "conformance/x402-recovery-control12.json is out of date: npm run vectors");
});

// ── a journal that is down ────────────────────────────────────────────────

function flaky(inner: Journal, down: () => boolean): Journal {
  const guard = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      if (down()) throw new Error("journal is down");
      return fn(...a);
    };
  return {
    ...inner,
    open: guard(inner.open),
    get: guard(inner.get),
    append: guard(inner.append),
    putResult: guard(inner.putResult),
    getResult: guard(inner.getResult),
  };
}

test("x402: a journal that is down before the claim refuses the sale; nothing runs, nothing is charged", async () => {
  let down = false;
  const w = world({}, flaky(memoryJournal(), () => down));
  const header = await sign(w, { q: "a" });
  down = true;
  const res = await post(w.app, { q: "a" }, header);
  assert.equal(res.status, 402);
  assert.equal(reasonOf(res), "detent_unavailable");
  assert.equal(w.control.handlerRuns, 0);
  assert.equal(w.chain.size, 0);
  assert.equal(w.alarms.at(-1)?.kind, "journal_error");
});

test("x402: a journal that goes down before the settle fails closed — no write-ahead, no charge", async () => {
  let down = false;
  const inner = memoryJournal();
  const w = world({}, flaky(inner, () => down));
  const header = await sign(w, { q: "a" });
  let release!: () => void;
  w.control.hold = new Promise<void>((r) => (release = r));
  const pending = post(w.app, { q: "a" }, header);
  for (let i = 0; i < 20; i++) await tick();
  down = true; // dies while the handler is running
  release();
  const res = await pending;

  assert.equal(res.status, 402);
  assert.equal(w.calls.settle, 0, "the facilitator must not be called without a durable record");
  assert.equal(w.chain.size, 0);
});

test("x402: a journal that goes down after the settle still delivers, and the sweep repairs the record", async () => {
  // Fail exactly the write that records a successful settle.
  const inner = memoryJournal();
  const append = inner.append;
  let down = true;
  inner.append = async (entry, seq) => {
    if (down && entry.state === "delivered") throw new Error("journal is down");
    return append(entry, seq);
  };
  const w = world({}, inner);
  const header = await sign(w, { q: "a" });
  const res = await post(w.app, { q: "a" }, header);
  assert.equal(res.status, 200, "the caller paid, so the caller gets the good");
  assert.equal(w.chain.size, 1);
  assert.equal(w.alarms.at(-1)?.kind, "settled_unrecorded");
  assert.deepEqual(await states(w.journal, w), ["settling"]);

  down = false;
  w.clock.advance(STALE + 1);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["delivered"]);
});

// ── payment-identifier: the retry that signs again ────────────────────────

test("x402: a second signature under the same payment identifier is never charged", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  const first = await sign(w, { q: "a" }, id);
  const second = await sign(w, { q: "a" }, id); // a fresh nonce, the same purchase
  assert.notEqual(first, second);

  const r1 = await post(w.app, { q: "a" }, first);
  assert.equal(r1.status, 200);
  const body = await r1.json();

  const r2 = await post(w.app, { q: "a" }, second);
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), body, "the retry gets the first purchase's result");
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.calls.settle, 1);
  assert.equal(w.chain.size, 1, "the second signature must never reach the chain");
  assert.deepEqual(await states(w.journal, w), ["delivered"]);
});

test("x402: another payer under the same payment identifier makes a purchase of its own, and collects nothing of mine", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id))).status, 200);

  const thief = new x402Client();
  registerExactEvmScheme(thief, { signer: privateKeyToAccount(generatePrivateKey()) });
  const res = await post(w.app, { q: "b" }, await sign({ app: w.app, client: thief }, { q: "b" }, id));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { answer: "answer to b", run: 2 }, "its own answer, from its own run");
  assert.equal(w.chain.size, 2, "and it paid for it");

  const mine = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id));
  assert.deepEqual(await mine.json(), { answer: "answer to a", run: 1 }, "my identifier still leads to my purchase");
  assert.equal(w.chain.size, 2);
});

// Reported by Selliksss, GHSA-4m74-9fm5-49xc.
test("x402: a stranger's failed attempts cannot use up someone else's payment identifier", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  const stranger = new x402Client();
  registerExactEvmScheme(stranger, { signer: privateKeyToAccount(generatePrivateKey()) });
  for (let i = 0; i < 40; i++) {
    await post(w.app, { fail: true, i }, await sign({ app: w.app, client: stranger }, { fail: true, i }, id));
  }
  assert.equal(w.chain.size, 0);

  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id))).status, 200);
  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id))).status, 200);
  assert.equal(w.chain.size, 1, "and the identifier still protects the buyer from a second charge");
});

test("x402: a buyer's own failures use up an identifier only after many attempts", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  for (let i = 0; i < 31; i++) await post(w.app, { fail: true, i }, await sign(w, { fail: true, i }, id));
  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id))).status, 200);

  const other = "pay_ffffffffffffffffffff";
  for (let i = 0; i < 32; i++) await post(w.app, { fail: true, i }, await sign(w, { fail: true, i }, other));
  const refused = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, other));
  assert.equal(reasonOf(refused), "payment_identifier_exhausted");
});

/**
 * The same payment in a form only the facilitator can read, as with a scheme
 * Detent does not know: it learns the payer from the facilitator, after the
 * identifier was looked up.
 */
function unreadable(header: string): string {
  const signed = decodePaymentSignatureHeader(header);
  const { authorization, ...rest } = signed.payload as Record<string, unknown>;
  signed.payload = { ...rest, sealed: authorization };
  return encodePaymentSignatureHeader(signed);
}

// The limit README states under Limits, pointed out by Selliksss.
test("x402: limit — buyers whose payer cannot be read share 32 attempts per payment identifier", async () => {
  const w = world({ pid: true });
  const buy = async (client: x402Client, body: Record<string, unknown>, id: string) =>
    post(w.app, body, unreadable(await sign({ app: w.app, client }, body, id)));
  const stranger = new x402Client();
  registerExactEvmScheme(stranger, { signer: privateKeyToAccount(generatePrivateKey()) });

  const id = "pay_0123456789abcdef0123";
  for (let i = 0; i < 31; i++) assert.equal((await buy(stranger, { fail: true, i }, id)).status, 500);
  assert.equal((await buy(w.client, { q: "a" }, id)).status, 200, "31 failures leave one attempt");
  assert.equal(w.chain.size, 1);

  const other = "pay_ffffffffffffffffffff";
  for (let i = 0; i < 32; i++) assert.equal((await buy(stranger, { fail: true, i }, other)).status, 500);
  const runs = w.control.handlerRuns;
  const refused = await buy(w.client, { q: "a" }, other);
  assert.equal(refused.status, 402);
  assert.equal(reasonOf(refused), "payment_identifier_exhausted");
  assert.equal(w.control.handlerRuns, runs, "refused before the handler");
  assert.equal(w.chain.size, 1, "and not charged");

  assert.equal((await buy(w.client, { q: "a" }, "pay_00000000000000000000")).status, 200, "another identifier is unaffected");
});

test("x402: a buyer whose payer cannot be read never collects, or pays for, another buyer's purchase", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  assert.equal((await post(w.app, { q: "a" }, unreadable(await sign(w, { q: "a" }, id)))).status, 200);

  const other = new x402Client();
  registerExactEvmScheme(other, { signer: privateKeyToAccount(generatePrivateKey()) });
  const res = await post(w.app, { q: "a" }, unreadable(await sign({ app: w.app, client: other }, { q: "a" }, id)));
  assert.equal(res.status, 402);
  assert.equal(reasonOf(res), "payment_identifier_reused");
  assert.doesNotMatch(await res.text(), /answer to a/);
  assert.equal(w.chain.size, 1, "the second buyer is not charged");

  const again = await post(w.app, { q: "a" }, unreadable(await sign(w, { q: "a" }, id)));
  assert.deepEqual(await again.json(), { answer: "answer to a", run: 1 }, "the first buyer still gets their result");
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.chain.size, 1);
});

test("x402: a purchase recorded by 0.7.0 keeps its payment identifier after the upgrade", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  const invoiceId = (await w.detent.chain())[0]!.receipt.invoiceId;
  // Where 0.7.0 and earlier wrote it: no payer in the key.
  const old = `x402pid_${sha256Hex(`${SELLER.toLowerCase()}\u0000${id}`).slice(0, 40)}_0`;
  await w.journal.putResult(old, { invoiceId });

  const again = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id));
  assert.deepEqual(await again.json(), { answer: "answer to a", run: 1 });
  assert.equal(w.chain.size, 1, "not charged again");
});

test("x402: a payment carrying two authorizations is refused, because the facilitator may charge the other one", async () => {
  // The SDK's facilitator charges `permit2Authorization` when both are there.
  // The extra `authorization` is unsigned, so it could name anyone's payment.
  const w = world();
  for (const extra of [{ from: "0x3cc0F8ada36C32F605d1764E03279Cc33A476a0A", nonce: "1", deadline: "9999999999" }, null]) {
    const both = decodePaymentSignatureHeader(await sign(w, { q: "a" }));
    (both.payload as Record<string, unknown>).permit2Authorization = extra;
    const res = await post(w.app, { q: "a" }, encodePaymentSignatureHeader(both));
    assert.equal(reasonOf(res), "detent_unsupported_payment");
  }
  assert.equal(w.control.handlerRuns, 0);
  assert.equal(w.chain.size, 0);
});

test("x402: a payment identifier cannot be reused for a different request", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id))).status, 200);

  const other = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id), `${URL_}?variant=2`);
  assert.equal(other.status, 402);
  assert.equal(reasonOf(other), "payment_already_used");
  assert.equal(w.chain.size, 1);
});

test("x402: a failed attempt releases its payment identifier for an honest retry", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  assert.equal((await post(w.app, { fail: true }, await sign(w, { fail: true }, id))).status, 500);
  assert.equal(w.chain.size, 0);

  const retry = await post(w.app, { fail: true, q: "x" }, await sign(w, { fail: true }, id));
  assert.equal(retry.status, 500, "the retry runs the handler again; it is a new attempt at the same purchase");
  assert.equal(w.control.handlerRuns, 2);
});

test("x402: two signatures racing for one payment identifier run the handler once", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  const one = await sign(w, { q: "a" }, id);
  const two = await sign(w, { q: "a" }, id);

  let release!: () => void;
  w.control.hold = new Promise<void>((r) => (release = r));
  const both = [post(w.app, { q: "a" }, one), post(w.app, { q: "a" }, two)];
  for (let i = 0; i < 20; i++) await tick();
  release();
  const results = await Promise.all(both);

  assert.deepEqual(results.map((r) => r.status).sort(), [200, 402]);
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.chain.size, 1);
});

// ── scope ─────────────────────────────────────────────────────────────────

test("x402: a route that settles before its handler is refused, uncharged", async () => {
  const w = world({ flow: "upfront" });
  const header = await sign(w, { q: "a" });
  const res = await post(w.app, { q: "a" }, header);
  assert.notEqual(res.status, 200);
  assert.equal(w.control.handlerRuns, 0);
  assert.equal(w.calls.settle, 0);
  assert.equal(w.chain.size, 0);
});

test("x402: a scheme the bridge is not configured for passes through untouched", async () => {
  const w = world({ schemes: ["auth-capture"] });
  const header = await sign(w, { q: "a" });
  const res = await post(w.app, { q: "a" }, header);
  assert.equal(res.status, 200, "the SDK serves it exactly as it would without Detent");
  assert.equal(w.chain.size, 1);
  assert.deepEqual(await states(w.journal, w), [], "and Detent records nothing about it");
});

test("x402: the strict gate's sweep leaves x402 payments to the bridge", async () => {
  const w = world();
  w.control.hold = new Promise(() => {});
  void post(w.app, { q: "a" }, await sign(w, { q: "a" }));
  for (let i = 0; i < 20; i++) await tick();

  const gate = new Detent(
    { payTo: SELLER },
    { journal: w.journal, facilitator: ledgerFacilitator(), producer: { produce: async () => "x" }, signer: hmacSigner(SECRET), clock: w.clock },
  );
  w.clock.advance(STALE + 1);
  assert.deepEqual(await gate.sweep(0), [], "the gate must not try to recover a payment it did not open");
  assert.deepEqual(await states(w.journal, w), ["producing"]);
});

// ── over a real database ──────────────────────────────────────────────────

function pgClient(db: PGlite): SqlClient {
  const exec = (runner: { query: (t: string, p?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): SqlExecutor => ({
    async query<R>(text: string, params: readonly unknown[] = []) {
      const r = await runner.query(text, [...params]);
      return { rows: r.rows as R[], rowCount: r.affectedRows ?? r.rows.length };
    },
  });
  return {
    ...exec(db),
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return (await db.transaction(async (tx) => fn(exec(tx)))) as T;
    },
  };
}

test("x402 over postgres: pay, replay, and three concurrent copies", async () => {
  const db = await PGlite.create();
  const sql = pgClient(db);
  await migrate(sql);
  const journal = postgresJournal(sql);
  const w = world({}, journal);

  const header = await sign(w, { q: "a" });
  let release!: () => void;
  w.control.hold = new Promise<void>((r) => (release = r));
  const copies = [post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header)];
  for (let i = 0; i < 50; i++) await tick();
  release();
  const results = await Promise.all(copies);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 402, 402]);
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.chain.size, 1);

  w.control.hold = undefined;
  const again = await post(w.app, { q: "a" }, header);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { answer: "answer to a", run: 1 });
  assert.equal(w.control.handlerRuns, 1);

  const rows = await sql.query<{ state: string }>(
    `select e.state from latch_entry e
       join (select invoice_id, max(seq) as seq from latch_entry group by invoice_id) m
         on m.invoice_id = e.invoice_id and m.seq = e.seq`,
  );
  assert.deepEqual(rows.rows.map((r) => r.state), ["delivered"]);
  await db.close();
});

test("x402 over postgres: a crash after the money moved is recovered from the database", async () => {
  const db = await PGlite.create();
  const sql = pgClient(db);
  await migrate(sql);
  const w = world({}, postgresJournal(sql));
  w.control.fault = "lands_then_hangs";
  const header = await sign(w, { q: "a" });
  void post(w.app, { q: "a" }, header);
  for (let i = 0; i < 50; i++) await tick();
  assert.equal(w.chain.size, 1);

  const b = instance({ journal: postgresJournal(sql), chain: w.chain, clock: w.clock });
  w.clock.advance(STALE + 1);
  const retry = await post(b.app, { q: "a" }, header);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 });
  assert.equal(b.control.handlerRuns, 0);
  assert.equal(w.chain.size, 1);
  await db.close();
});

// ── the oracle ────────────────────────────────────────────────────────────

const PROBE = {
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payer: "0x3cc0F8ada36C32F605d1764E03279Cc33A476a0A",
  nonce: "0xa7a2ccad325d7e79515c36d917b4e7505e7b0f7d4dd7af21569febfe76e9188b",
  payTo: SELLER,
  amountMicros: 10_000,
  method: "eip3009" as const,
  expiresAt: 0,
};
const WORD = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

function rpc(reply: unknown, status = 200) {
  const seen: { url: string; body: { method: string; params: [{ to: string; data: string }, string] } }[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(reply), { status });
  }) as typeof fetch;
  return { fake, seen };
}

test("oracle: asks the token contract authorizationState(payer, nonce), at the block whose time it checks", async () => {
  const no = rpcBy({ eth_getBlockByNumber: { number: "0x10", timestamp: "0x64" }, eth_call: WORD(0) });
  const oracle = eip3009Oracle({ rpcUrls: { "eip155:8453": "https://rpc.test" }, fetch: no.fake });
  assert.equal(await oracle({ ...PROBE, expiresAt: 101_000 }), "pending", "chain time 100 s, valid until 101 s");
  assert.equal(await oracle({ ...PROBE, expiresAt: 71_000 }), "pending", "past the deadline, but only by a shallow reorg");
  assert.equal(await oracle({ ...PROBE, expiresAt: 70_000 }), "cannot_land");

  const call = no.seen.find((s) => s.body.method === "eth_call")?.body;
  assert.equal(call?.params[1], "0x10");
  assert.equal(call?.params[0].to, PROBE.asset);
  assert.equal(
    call?.params[0].data,
    "0xe94a0102" + "0".repeat(24) + PROBE.payer.slice(2).toLowerCase() + PROBE.nonce.slice(2),
  );
});

/** An endpoint with a fixed result per method. */
function rpcBy(results: Record<string, unknown>) {
  const seen: { body: { method: string; params: any[] } }[] = [];
  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    seen.push({ body });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: results[body.method] }));
  }) as typeof fetch;
  return { fake, seen };
}

test("oracle: a malformed authorizationState answer is not an answer", async () => {
  for (const bad of ["0x", "yes", null]) {
    const { fake } = rpcBy({ eth_getBlockByNumber: { number: "0x10", timestamp: "0x64" }, eth_call: bad });
    await assert.rejects(eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: fake })(PROBE), /malformed result/);
  }
});

test("oracle: anything short of an answer throws, so the bridge waits instead of guessing", async () => {
  const cases: [string, unknown, number][] = [
    ["empty result from a non-contract", { result: "0x" }, 200],
    ["rpc error", { error: { message: "execution reverted" } }, 200],
    ["http failure", {}, 503],
    ["garbage", { result: "yes" }, 200],
  ];
  for (const [name, reply, status] of cases) {
    const { fake } = rpc(reply, status);
    const oracle = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: fake });
    await assert.rejects(oracle(PROBE), Error, name);
  }
  const { fake } = rpc({ result: WORD(1) });
  const oracle = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: fake });
  await assert.rejects(oracle({ ...PROBE, network: "eip155:1" }), /no RPC URL/);
  await assert.rejects(oracle({ ...PROBE, method: "permit2" }), /cannot answer/);
  await assert.rejects(oracle({ ...PROBE, nonce: "0x01" }), /32 bytes/);
});

/**
 * A pretend Base: block n has timestamp T0 + 2n, and one AuthorizationUsed
 * event sits at `eventBlock`. Answers only the calls findTransaction makes.
 */
function chainRpc(eventBlock: number, eventTopics?: string[]) {
  const HEAD = 100_000, T0 = 1_700_000_000;
  const USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
  const word = (h: string) => "0x" + h.slice(2).toLowerCase().padStart(64, "0");
  const topics = eventTopics ?? [USED, word(PROBE.payer), PROBE.nonce];
  const ranges: [number, number][] = [];
  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: any[] };
    let result: unknown;
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? HEAD : parseInt(params[0], 16);
      result = { number: "0x" + n.toString(16), timestamp: "0x" + (T0 + 2 * n).toString(16) };
    } else if (method === "eth_getLogs") {
      const lo = parseInt(params[0].fromBlock, 16), hi = parseInt(params[0].toBlock, 16);
      ranges.push([lo, hi]);
      const asked = params[0].topics as string[];
      const match = asked.every((t, i) => t.toLowerCase() === topics[i]?.toLowerCase());
      result = eventBlock >= lo && eventBlock <= hi && match
        ? [{ blockNumber: "0x" + eventBlock.toString(16), transactionHash: WORD(0xbeef), topics, removed: false }]
        : [];
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  }) as typeof fetch;
  const at = (n: number) => (T0 + 2 * n) * 1000; // the time block n was made, in ms
  return { fake, ranges, at, HEAD };
}

test("oracle: findTransaction finds the transaction that used the authorization, inside the payment's window", async () => {
  const c = chainRpc(99_000);
  const oracle = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: c.fake });
  // Seen at block 98,950; valid until block 99,100. The event is at 99,000.
  const tx = await oracle.findTransaction!({ ...PROBE, openedAt: c.at(98_950), expiresAt: c.at(99_100) });
  assert.equal(tx, WORD(0xbeef));
  for (const [lo, hi] of c.ranges) {
    assert.ok(hi - lo + 1 <= 200, "never asks for more than the RPC's range limit");
    assert.ok(lo >= 98_900 && hi <= 99_150, `searches only near the payment's window, not ${lo}-${hi}`);
  }
});

test("oracle: findTransaction still searches the recent blocks when openedAt is later than now", async () => {
  // Found live: the journal's opening entry carries the expiry time, and a
  // window starting there searched nothing. The bridge now passes the earliest
  // entry; the oracle also clamps, so a bad openedAt cannot hide a fresh payment.
  const c = chainRpc(100_000 - 10);
  const oracle = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: c.fake });
  const tx = await oracle.findTransaction!({ ...PROBE, openedAt: c.at(c.HEAD + 150), expiresAt: c.at(c.HEAD + 150) });
  assert.equal(tx, WORD(0xbeef));
});
test("x402: the oracle is told when the payment arrived, not when it expires", async () => {
  // Both journals stamp the opening entry with the expiry time; a lookup
  // window starting there would miss a payment that has already landed.
  const w = world();
  w.control.fault = "lands_then_hangs";
  const header = await sign(w, { q: "a" });
  const arrived = w.clock.now();
  void post(w.app, { q: "a" }, header);
  for (let i = 0; i < 20; i++) await tick();

  const b = w.boot();
  w.clock.advance(STALE + 1);
  assert.deepEqual((await b.detent.sweep()).map((r) => r.state), ["delivered"]);
  const probe = b.probes.at(-1);
  assert.ok(probe?.openedAt !== undefined && probe.openedAt <= arrived + 1, `openedAt ${probe?.openedAt} should be the arrival ${arrived}`);
  assert.ok(probe!.openedAt! < probe!.expiresAt);
  assert.equal((await b.detent.chain())[0]?.receipt.settlementRef, "0xtx1");
});

test("oracle: findTransaction returns null rather than guess, and ignores an event for another nonce", async () => {
  // Not in the window.
  const far = chainRpc(50_000);
  const o1 = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: far.fake });
  assert.equal(await o1.findTransaction!({ ...PROBE, openedAt: far.at(98_950), expiresAt: far.at(99_100) }), null);

  // A window wider than maxLogCalls chunks is not searched at all.
  const wide = chainRpc(99_000);
  const o2 = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: wide.fake, maxLogCalls: 2 });
  assert.equal(await o2.findTransaction!({ ...PROBE, openedAt: wide.at(90_000), expiresAt: wide.at(99_100) }), null);
  assert.equal(wide.ranges.length, 0);

  // An RPC that returns an event for a different nonce is not believed.
  const other = chainRpc(99_000, ["0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5", "0x" + PROBE.payer.slice(2).toLowerCase().padStart(64, "0"), WORD(7)]);
  const lying = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "eth_getLogs") body.params[0].topics[2] = WORD(7); // the fake answers for nonce 7
    return other.fake(url, { ...init, body: JSON.stringify(body) });
  }) as typeof fetch;
  const o3 = eip3009Oracle({ rpcUrls: { "eip155:8453": "u" }, fetch: lying });
  assert.equal(await o3.findTransaction!({ ...PROBE, openedAt: other.at(98_950), expiresAt: other.at(99_100) }), null);
});

// ── a caller that signs again while a settle is unresolved ────────────────

test("x402: while a settle is unresolved, a new signature for the same purchase is refused if it carries the payment identifier", async () => {
  const w = world({ pid: true });
  const id = "pay_0123456789abcdef0123";
  w.control.fault = "fails_clean";
  const first = await sign(w, { q: "a" }, id);
  assert.equal((await post(w.app, { q: "a" }, first)).status, 402);
  assert.deepEqual(await states(w.journal, w), ["settling"], "the first payment may still land");

  // The SDK answered 402, so an obedient client signs again.
  w.control.fault = "none";
  const second = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id));
  assert.equal(second.status, 402);
  assert.equal(reasonOf(second), "payment_in_progress");
  assert.equal(w.chain.size, 0, "the second signature is never settled");
  assert.equal(w.control.handlerRuns, 1);
});

test("x402: limit — without a payment identifier, a re-signed payment is a new purchase and both can be charged", async () => {
  const w = world();
  w.control.fault = "fails_clean";
  const first = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, first)).status, 402);

  w.control.fault = "none";
  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }))).status, 200);

  // The first authorization lands after all (a delayed broadcast).
  const auth = decodePaymentSignatureHeader(first).payload.authorization as { from: string; nonce: string };
  w.chain.use(auth.from, auth.nonce);
  w.clock.advance(STALE + 1);
  await w.detent.sweep();

  assert.equal(w.chain.size, 2, "two charges for one purchase: what payment-identifier exists to prevent");
  // Each charge is still matched by a good the caller can collect; nothing is charged for nothing.
  assert.deepEqual((await states(w.journal, w)).sort(), ["delivered", "delivered"]);
});

// ── a payment identifier derived from the purchase ────────────────────────

test("purchasePaymentId: stable per purchase, distinct across purchases, valid for the extension", async () => {
  const { isValidPaymentId } = await import("@x402/extensions/payment-identifier");
  const { purchasePaymentId } = await import("../src/x402/index.ts");

  const a = purchasePaymentId("order-42");
  assert.equal(purchasePaymentId("order-42"), a, "the same purchase gives the same identifier, every time");
  assert.notEqual(purchasePaymentId("order-43"), a);
  assert.notEqual(purchasePaymentId("0xBuyer", "order-42"), a, "every part counts");
  assert.notEqual(purchasePaymentId("ab", "c"), purchasePaymentId("a", "bc"), "parts cannot run into each other");
  assert.equal(isValidPaymentId(a), true, "the SDK accepts it");
  assert.doesNotMatch(a, /order/, "it reveals nothing about the order");
  assert.throws(() => purchasePaymentId());
  assert.throws(() => purchasePaymentId("order-42", ""));
});

test("x402: a buyer told 'failed' who signs again for the same order is not charged twice", async () => {
  const { purchasePaymentId } = await import("../src/x402/index.ts");
  const w = world({ pid: true });
  const id = purchasePaymentId("order-42");

  w.control.fault = "fails_clean"; // the buyer is told it failed; the first payment is still live
  const first = await sign(w, { q: "a" }, id);
  assert.equal((await post(w.app, { q: "a" }, first)).status, 402);

  w.control.fault = "none";
  const again = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, purchasePaymentId("order-42")));
  assert.equal(reasonOf(again), "payment_in_progress", "the re-signed payment for the same order is refused");
  assert.equal(w.chain.size, 0);

  // Retrying the original payment finishes the purchase: one charge, one answer.
  w.clock.advance(STALE + 1);
  const retry = await post(w.app, { q: "a" }, first);
  assert.equal(retry.status, 200);
  assert.equal(w.chain.size, 1);
  assert.equal(w.control.handlerRuns, 1);
});

// ── the report page ───────────────────────────────────────────────────────

test("journalReport: a read-only page of where every payment ended, safe to open", async () => {
  const { journalReport, journalReportData } = await import("../src/report.ts");
  const db = await PGlite.create();
  const sql = pgClient(db);
  await migrate(sql);
  const w = world({}, postgresJournal(sql));

  assert.equal((await post(w.app, { q: "a" }, await sign(w, { q: "a" }))).status, 200); // delivered
  assert.equal((await post(w.app, { fail: true }, await sign(w, { fail: true }))).status, 500); // void

  const data = await journalReportData(sql, { now: Date.UTC(2026, 10, 14) });
  assert.equal(data.payments.length, 2);
  assert.deepEqual(data.payments.map((p) => p.outcome).sort(), ["delivered", "void"]);
  const delivered = data.payments.find((p) => p.outcome === "delivered");
  assert.equal(delivered?.amount, "10000");
  assert.equal(delivered?.reference, "0xtx1");
  assert.deepEqual(delivered?.steps.map((s) => s.state), ["quoted", "producing", "settling", "delivered"]);
  assert.match(delivered?.payer ?? "", /^0x[0-9a-fA-F]{40}$/);
  assert.equal(data.receipts, 1);
  assert.equal(data.truncated, false);
  assert.equal((await journalReportData(sql, { limit: 1 })).truncated, true);
  assert.doesNotMatch(JSON.stringify(data), /tokenHash/, "the replay token's hash stays out of the report");

  const hostile = "</script><script>alert(1)</script>";
  const html = await journalReport(sql, { title: hostile, now: Date.UTC(2026, 10, 14) });
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/, "the page may not load or send anything");
  assert.doesNotMatch(html, /<script>alert/, "a hostile title cannot become markup");
  assert.equal(html.split("</script>").length - 1, 3, "exactly the page's own three scripts close");
  assert.doesNotMatch(html, /\b(src|href)="https?:/, "no external resources");

  // The data the page draws from is the same data, carried as inert JSON.
  const embedded = html.match(/<script id="detent-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1] ?? "";
  assert.equal(JSON.parse(embedded).title, hostile);
  assert.equal(JSON.parse(embedded).payments.length, 2);
  await db.close();
});

// ── detent.http(): the 409 the x402 recovery spec requires ─────────────────
//
// x402-foundation/x402#3848 §5.1(6)-(7) and control 9: a copy that loses the
// claim, or a retry while a settle is unresolved, MUST NOT get a payment
// challenge. A 402 invites a second signature; a 409 says "retry this one".

type Conflict = { error: string; reason: string; retry: string; message: string };

async function conflictOf(res: Response, status = 409): Promise<Conflict> {
  assert.equal(res.status, status);
  assert.equal(res.headers.get("payment-required"), null, `a ${status} carries no payment challenge`);
  return (await res.json()) as Conflict;
}

test("x402 http(): three copies of one payment run the handler once; the losers get 409, never a 402", async () => {
  const w = world({ conform: true });
  const header = await sign(w, { q: "a" });
  let release!: () => void;
  w.control.hold = new Promise<void>((r) => (release = r));
  const copies = [post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header)];
  for (let i = 0; i < 20; i++) await tick();
  release();
  const results = await Promise.all(copies);

  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  for (const r of results.filter((r) => r.status === 409)) {
    assert.equal(r.headers.get("retry-after"), "2");
    assert.deepEqual(
      { ...(await conflictOf(r)), message: "" },
      { error: "operation_in_flight", reason: "payment_in_progress", retry: "same_payment", message: "" },
    );
  }
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.calls.settle, 1);
  assert.equal(w.chain.size, 1);

  // A copy that arrives afterwards collects the stored response.
  const late = await post(w.app, { q: "a" }, header);
  assert.equal(late.status, 200);
  assert.equal(w.control.handlerRuns, 1);
});

test("x402 http(): a settle that fails while the payment could still land is answered 409, and retrying it finishes with one charge", async () => {
  const w = world({ conform: true });
  w.control.fault = "fails_clean";
  const header = await sign(w, { q: "a" });

  // Stock wiring answers this with the SDK's settlement-failure 402.
  const first = await post(w.app, { q: "a" }, header);
  assert.equal((await conflictOf(first)).error, "operation_in_flight");
  assert.deepEqual(await states(w.journal, w), ["settling"]);

  const early = await post(w.app, { q: "a" }, header);
  assert.equal((await conflictOf(early)).reason, "payment_in_progress");

  w.control.fault = "none";
  w.clock.advance(STALE + 1);
  const retry = await post(w.app, { q: "a" }, header);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { answer: "answer to a", run: 1 });
  assert.equal(w.chain.size, 1);
  assert.equal(w.control.handlerRuns, 1);
});

test("x402 http(): a new signature for a purchase whose settle is unresolved gets 409 and is never charged", async () => {
  const w = world({ conform: true, pid: true });
  const id = "pay_0123456789abcdef0123";
  w.control.fault = "fails_clean";
  const first = await sign(w, { q: "a" }, id);
  await conflictOf(await post(w.app, { q: "a" }, first));

  w.control.fault = "none";
  const second = await post(w.app, { q: "a" }, await sign(w, { q: "a" }, id));
  assert.equal((await conflictOf(second)).retry, "same_payment");
  assert.equal(w.chain.size, 0);
  assert.equal(w.control.handlerRuns, 1);
});

test("x402 http(): a retry the facilitator rejects because the first settle landed gets 409, not a 402", async () => {
  // No oracle, so only the sweep can learn the outcome once the payment expires.
  const w = world({ conform: true, oracle: false });
  w.control.fault = "lands_then_throws";
  const header = await sign(w, { q: "a" });
  await conflictOf(await post(w.app, { q: "a" }, header));

  // Stale, so the retry resumes; the facilitator now says the nonce is used.
  w.control.fault = "none";
  w.clock.advance(STALE + 1);
  const retry = await post(w.app, { q: "a" }, header);
  assert.equal((await conflictOf(retry)).reason, "payment_in_progress");
  assert.equal(w.chain.size, 1, "charged once, by the first settle");
  assert.equal(w.control.handlerRuns, 1);
});

test("x402 http(): a stuck payment stays blocked with 503 payment_unresolved", async () => {
  const w = world({ conform: true, oracle: false });
  w.control.fault = "lands_then_throws";
  const header = await sign(w, { q: "a" });
  await conflictOf(await post(w.app, { q: "a" }, header));
  w.clock.advance(500_000);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["stuck"]);

  // Spec 0.9 control 11: 503, the reason named, no Retry-After.
  const retry = await post(w.app, { q: "a" }, header);
  const body = await conflictOf(retry, 503);
  assert.equal(body.error, "operation_in_flight");
  assert.equal(body.reason, "payment_unresolved");
  assert.equal(body.retry, "same_payment");
  assert.equal(retry.headers.get("retry-after"), null, "no promise of a quick answer: a human must look");
  assert.equal(w.chain.size, 1);
});

test("x402 http(): every other answer is untouched", async () => {
  const w = world({ conform: true });

  // The price.
  const unpaid = await post(w.app, { q: "a" });
  assert.equal(unpaid.status, 402);
  assert.ok(unpaid.headers.get("payment-required"));

  // A normal purchase, then a replay with the same payment.
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  assert.equal(reasonOf(await post(w.app, { q: "a" }, header, `${URL_}?other=1`)), "payment_already_used");

  // A failed handler closes the payment with nothing charged: a 402 is honest there.
  const failed = await sign(w, { fail: true });
  assert.equal((await post(w.app, { fail: true }, failed)).status, 500);
  const closed = await post(w.app, { fail: true }, failed);
  assert.equal(closed.status, 402);
  assert.equal(reasonOf(closed), "payment_closed");

  // A settle that fails and provably can never land is void; a 402 is honest there too.
  w.control.fault = "fails_clean";
  const expiring = await sign(w, { q: "c" });
  await conflictOf(await post(w.app, { q: "c" }, expiring));
  w.clock.advance(400_000);
  assert.deepEqual((await w.detent.sweep()).map((r) => r.state), ["void"]);
  assert.equal(w.chain.size, 1);
});

test("x402 http(): wrapping is idempotent and returns the same server", () => {
  const server = new x402ResourceServer({} as FacilitatorClient);
  const detent = detentX402(server, { journal: memoryJournal() });
  const http = new x402HTTPResourceServer(server, {});
  const wrapped = detent.http(http);
  assert.equal(wrapped, http);
  const once = http.processHTTPRequest;
  assert.equal(detent.http(http).processHTTPRequest, once, "a second call does not wrap again");
});

test("x402 http(): two copies of one retry racing to finish a settle — the loser gets 409, never a 402", async () => {
  const w = world({ conform: true });
  w.control.fault = "fails_clean";
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 409);
  w.control.fault = "none";
  w.clock.advance(STALE + 1);

  const both = await Promise.all([post(w.app, { q: "a" }, header), post(w.app, { q: "a" }, header)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(w.chain.size, 1);
  assert.equal(w.control.handlerRuns, 1);
});

test("x402 http(): a retry while the journal is down gets 503 'retry the same payment', not an invitation to pay again", async () => {
  let down = false;
  const inner = memoryJournal();
  const journal = new Proxy(inner, {
    get: (t, k, r) => (down && typeof Reflect.get(t, k, r) === "function" ? async () => Promise.reject(new Error("db down")) : Reflect.get(t, k, r)),
  });
  const w = world({ conform: true }, journal);
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200); // paid, and say the reply was lost

  down = true;
  const retry = await post(w.app, { q: "a" }, header);
  assert.equal(retry.status, 503);
  assert.equal(retry.headers.get("payment-required"), null, "no payment challenge");
  assert.ok(retry.headers.get("retry-after"));
  const body = (await retry.json()) as Record<string, string>;
  assert.equal(body.reason, "detent_unavailable");
  assert.equal(body.retry, "same_payment");

  down = false;
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  assert.equal(w.chain.size, 1);
});

test("x402: public payment details alone never trigger a read of the whole receipt chain", async () => {
  let reads = 0;
  const inner = memoryJournal();
  const journal: Journal = { ...inner, readChain: () => (reads++, inner.readChain()) };
  const w = world({}, journal);
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  const forged = decodePaymentSignatureHeader(header);
  delete (forged as { extensions?: unknown }).extensions;
  reads = 0;
  for (let i = 0; i < 5; i++) assert.equal((await post(w.app, { q: "a" }, encodePaymentSignatureHeader(forged))).status, 402);
  assert.equal(reads, 0);
});

test("x402: with bindBody, a retry with a different body is refused instead of getting the first one's answer", async () => {
  const w = world({ bindBody: true });
  const header = await sign(w, { q: "a" });
  assert.equal((await post(w.app, { q: "a" }, header)).status, 200);
  assert.equal(reasonOf(await post(w.app, { q: "b" }, header)), "payment_already_used");
  const same = await post(w.app, { q: "a" }, header);
  assert.deepEqual(await same.json(), { answer: "answer to a", run: 1 });
  assert.equal(w.control.handlerRuns, 1);
  assert.equal(w.chain.size, 1);
});
