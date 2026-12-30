# Detent

*On npm as `detent402`. Formerly **Latch** (`latch402`). Renamed because another x402 project,
the @latch402 readiness scanner for OKX.AI, had the name first. Same code, same
promise; see [Moving from latch402](#moving-from-latch402).*

**Settlement safety for x402.** One promise, enforced:

> A caller is charged **if and only if** it received the good.

x402 is finished infrastructure. Cloudflare and AWS ship it at the edge, the
Linux Foundation runs the standard, and Visa, Mastercard, Stripe, Google and
Coinbase are members. Nobody needs another paywall.

What is *not* finished is the join between "the money moved" and "the customer
was served". The official SDK keeps a payment's state in process memory, which
is enough until something goes wrong in between: a crash, a lost response, a
settle that reports failure after it broadcast, three copies of one payment
arriving at once. Detent makes that state durable, through the SDK's own
lifecycle hooks.

## Quick start

You already sell an endpoint with the official x402 SDK. Detent adds about
fifteen lines to that server; your route handlers do not change.

**You need:** Postgres (each payment's record lives there, which is what
survives a crash), Node 20+, and an RPC URL for your chain, so Detent can ask
the token contract whether a payment landed.

```bash
npm install detent402 @x402/extensions
```

```ts
import { migrate, postgresJournal } from "detent402";
import { eip3009Oracle, detentX402 } from "detent402/x402";

await migrate(sql); // 1. create the tables, once at deploy

const detent = detentX402(server, { // 2. attach to your x402ResourceServer
  journal: postgresJournal(sql),
  oracle: eip3009Oracle({ rpcUrls: { "eip155:8453": BASE_RPC_URL } }),
  onAlarm: (alarm) => console.error("detent", alarm), // wire to your pager
});

// 3. on each paid route: extensions: { ...detent.declare() }
// 4. wrap the middleware, so an in-flight payment gets 409, not a fresh 402:
app.use(paymentMiddlewareFromHTTPServer(detent.http(httpServer)));

// 5. finish payments whose process died; safe to run in every instance
setInterval(() => detent.sweep().catch(console.error), 30_000);
```

`sql` is a two-method shape (`query`, `transaction`) that `pg`, `postgres.js`
and PGlite each wrap in a few lines. The complete wiring, with imports, is in
[Use it with the official SDK](#use-it-with-the-official-sdk). To see it work
first, with no database, wallet or network: [See it work](#see-it-work).

**Using Detent, even just trying it?** Say so in an
[issue](https://github.com/Hitek-cel/detent/issues) or mention
[@Hitek_cel](https://x.com/Hitek_cel) on X. Detent sends nothing home, so
that is the only way its author learns anyone uses it, and it shapes what gets
built next.

## Status

**0.7.1. Not yet used in production by anyone, including its author.**

- It plugs into the official SDK (`@x402/core` 2.30 and 2.31, tested with `@x402/hono`
  and `@x402/fetch`). The official client pays an official server through it.
- Every guarantee below is a test in this repository. The chain in those tests
  is a fake; the facilitator's failures are injected.
- **It has run live on Base Sepolia** (2026-11-13), through the public x402
  facilitator, with test USDC: `npm run example:testnet`. Every step held, and
  the chain showed exactly one charge per purchase — four for four in the
  latest run. The lost reply, the duplicate copies, the buyer who signed again
  for the same order and the crash recovery moved nothing extra.
- **It has also run live through PayAI's facilitator** (2026-11-16):
  `node examples/x402-demo.ts --testnet --facilitator payai`. Same steps, same
  result, four charges for four purchases, all settled by PayAI. Detent is not
  affiliated with or endorsed by PayAI; using any facilitator means accepting
  its terms.
- **It has not handled real money.** Nothing here has run on mainnet or in
  production.
- It covers one payment flow of one scheme. See [Limits](#limits).
- It follows the in-flight rule of the proposed x402 recovery extension
  ([x402-foundation/x402#3848](https://github.com/x402-foundation/x402/pull/3848),
  0.9, §5.1(6)–(7), controls 9 and 11). A payment that is still being processed
  is answered `409 operation_in_flight` ("retry this same payment"), and one
  that is stuck `503 payment_unresolved`, never a 402 that invites a second
  signature. That needs `detent.http()`; see below.

If you try it and it breaks, that report is worth more to this project than a
star. [Open an issue.](https://github.com/Hitek-cel/detent/issues)

The story behind it — what the official SDK does on its own, what broke, and
what changed upstream — is in [docs/writeup.md](docs/writeup.md).

## See it work

```bash
git clone https://github.com/Hitek-cel/detent && cd detent && npm install
npm run example
```

This starts a real HTTP server on `127.0.0.1`, protects it with Detent over an
in-process PostgreSQL, and pays it with the official x402 client. Then it
breaks things on purpose: a lost reply, three copies of one payment, a buyer
told "failed" who signs again for the same order, and a server that dies right
after the money moved. The chain is simulated, so it needs no network, keys or
wallet.

`npm run example:testnet` runs the same steps live on Base Sepolia,
through the public x402 facilitator, with free test USDC. It creates a
throwaway wallet in `.detent-demo/` (ignored by git) and tells you how to fund
it from Circle's faucet. It refuses any network but Base Sepolia and prints
every request it makes.

## See your payments

In your own app, the dashboard comes from one call against your Postgres
journal (the same `sql` Detent already uses):

```ts
import { journalReport, journalReportData } from "detent402";

const html = await journalReport(sql, { title: "Payments", refreshSeconds: 60 });
const data = await journalReportData(sql); // the same data as plain objects, to build on
```

Serve it only to yourself, behind your own admin auth: it lists your payments
and your buyers' addresses. It reads the Postgres tables directly, so it
does not work with `memoryJournal`.

From a clone of this repo, the same page opens for the demo's payments:

```bash
npm run report            # after npm run example
npm run report:testnet    # after npm run example:testnet
```

What the page shows:

- **Headline numbers**: collected, payments, buyers, median time to deliver,
  and anything that needs a human.
- **Where every payment ended**, activity over time, what sold by route, top
  buyers, and the recoveries Detent made.
- **Every payment**, sortable, with a step-by-step timeline when you click a
  row and a link to its settlement on the block explorer.
- **Filters** for time range, outcome and free-text search that scope the
  whole page, **CSV export** of what is shown, a table view of the chart, and
  a **light / dark / auto** theme switch that remembers your choice.

The page is read-only and self-contained: it loads nothing from the network,
and a Content-Security-Policy forbids it from trying.

## Use it with the official SDK

```bash
npm install detent402 @x402/extensions
```

```ts
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { migrate, postgresJournal } from "detent402";
import { eip3009Oracle, detentX402 } from "detent402/x402";
import { PAYMENT_IDENTIFIER, declarePaymentIdentifierExtension } from "@x402/extensions/payment-identifier";

await migrate(sql); // once at deploy; safe to re-run

const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR_URL }))
  .register("eip155:8453", new ExactEvmScheme());

const detent = detentX402(server, {
  journal: postgresJournal(sql),
  // Asks the token contract whether a payment landed. See "Never trust a failed settle".
  oracle: eip3009Oracle({ rpcUrls: { "eip155:8453": BASE_RPC_URL } }),
  onAlarm: (alarm) => console.error("detent", alarm),
});

const httpServer = new x402HTTPResourceServer(server, {
  "POST /answer": {
    accepts: { scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: PAY_TO },
    // detent: collect a paid response again after a lost reply or a crash.
    // payment-identifier: a re-signed retry is never charged twice, if the client
    // sends the same identifier for the same purchase (see Limits).
    extensions: { ...detent.declare(), [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension() },
  },
});

// detent.http(): a payment still being processed gets 409 operation_in_flight
// ("retry this same payment") instead of a 402 payment challenge.
app.use(paymentMiddlewareFromHTTPServer(detent.http(httpServer)));

// Finishes payments whose process died. Run it in every instance; it is safe to race.
setInterval(() => detent.sweep().catch(console.error), 30_000);
```

That is the whole integration. Your route handlers do not change. `sql` is a
two-method shape (`query`, `transaction`) that `pg`, `postgres.js` and PGlite
each wrap in about ten lines, so Detent has **no runtime dependencies** and you
keep your own driver. The hooks live on `x402ResourceServer`, so the Express
and Next adapters get the same behaviour; the tests here drive Hono.

`detent.http()` wraps the SDK's `x402HTTPResourceServer` (the object every
adapter's `paymentMiddlewareFromHTTPServer` takes) and returns the same
server. It rewrites only the refusals Detent itself made as "still in flight";
every other answer passes through untouched. The 409 looks like this:

```http
HTTP/1.1 409 Conflict
Retry-After: 2

{"error":"operation_in_flight","reason":"payment_in_progress","retry":"same_payment",
 "message":"This payment is still being processed. Retry this same payment; do not sign a new one."}
```

A payment whose outcome is unknown and has been alarmed (`stuck`) gets
`503` with the same body, `"reason":"payment_unresolved"` and no `Retry-After`:
this one payment is blocked until someone checks the chain, not the server
being down (spec 0.9, control 11). With the
stock `paymentMiddleware(routes, server)` everything else here still holds,
but those refusals go out as `402 payment_in_progress`.

## What changes

Each row is a test in `test/x402.test.ts`, run against the real SDK packages.
The middle column is what those same tests observe with Detent switched off.

| What happens | SDK alone | With Detent |
|---|---|---|
| Three copies of one payment arrive together | the handler runs three times | it runs once; the others get `409 operation_in_flight` |
| A settle fails while the payment could still land | a 402, inviting a second signature | `409 operation_in_flight`: retry the same payment, which finishes it |
| The settle moves money, then reports failure or times out | the caller is charged and gets a 402 | the chain is asked; the caller gets what it paid for |
| The process dies after the money moved | charged, nothing delivered, no record | the next process finds it; a retry returns the stored response |
| The process dies inside the handler | no record | the claim is closed; nothing was charged |
| The caller retries the same paid request after a lost reply | rejected, the payment is spent | the stored response comes back; no second charge |
| The caller signs again under the same `payment-identifier` | charged twice | answered from the store; the second signature never settles |
| The database is down | — | the sale is refused before anything is charged |

One test kills the server at **every journal write** of a payment, both just
before and just after the write became durable, then restarts and checks the
books: 48 cases, each asserting that the caller was charged exactly when the
good is collectable, and never twice.

## How it works on x402

The SDK's default flow is *verify → run the handler → settle → release the
response*. The handler runs before any money moves and its response is held
back until the settle lands. So nothing ever needs refunding; what needs
protecting is the record. Detent journals each step, write-ahead, and every
write is a compare-and-set:

```mermaid
stateDiagram-v2
    [*] --> quoted: verified, claimed
    quoted --> producing: handler running
    producing --> settling: response stored, settle requested
    producing --> void: handler failed / process died
    settling --> delivered: settled
    settling --> settling: retry finishes an unlanded settle
    settling --> void: expired unused
    settling --> stuck: outcome unknowable
    delivered --> [*]
    void --> [*]
    stuck --> delivered: operator asks again, it paid
    stuck --> void: operator asks again, it did not
    stuck --> [*]
```

**One claim per payment.** A payment is identified the way the chain
identifies it: by (payer, nonce). The claim is an atomic insert made after the
facilitator verifies the payment and before the handler runs, so of any number
of concurrent copies exactly one proceeds. Because the claim comes after
verification, junk payment headers cannot fill your database.

**Store the good before asking for the money.** The handler's response is
written to the journal before the settle is requested. Whatever happens to the
process next, a payment that lands has something to deliver.

**Never trust a failed settle.** A settle can broadcast and then time out, or
land and lose its response. On any failure Detent asks an oracle instead of
believing the facilitator. `eip3009Oracle` asks the token contract, read-only.
A used authorization is not proof of payment: the buyer can use it up without
paying, by cancelling it or by signing it again to pay someone else. So the
oracle finds the transaction and checks that at least the price moved from the
payer to you. If it did, the caller gets the response. If the authorization
went elsewhere, the payment is `void` and nothing is released. If it is unused,
the payment stays `settling` until the chain's own clock passes its
`validBefore`, because until then it still could land. That check needs an RPC
endpoint that serves `eth_getLogs`; without one, a payment whose settle reply
was lost waits, and ends `stuck` rather than being released on a guess. When the facilitator's reply was lost, the oracle
also looks up the transaction that used the authorization (its
`AuthorizationUsed` event, searched only within the payment's own time window),
so a recovered payment still has a settlement link in the report and on its
receipt. That lookup is best effort and never changes an outcome.

**Recovery never charges.** The sweep only learns what already happened. It
marks a payment `delivered` when the chain says it settled and `void` when it
can no longer land. Only the caller's own retry, re-verified by the
facilitator, can finish a settle that never went out.

**A stored response is not a free copy.** Everything in a settled EIP-3009
payment — payer, nonce, signature — is in the settlement transaction's
calldata, on a public chain. So "the same payment again" proves nothing. The
`detent` extension puts a fresh random token in each 402; the SDK's client
echoes it back with the payment; it travels only inside TLS and never reaches
the chain. A retry gets the stored response only by presenting it. A new
signature under an existing `payment-identifier` is verified by the facilitator
and must come from the same payer. Each payer's identifiers are its own, so a
stranger who guesses one can neither collect under it nor block it.

**`stuck` is deliberate.** A payment that expired with no way to learn whether
it landed is neither voided (which could hide a charge) nor marked delivered
(which could invent one). It raises an alarm for a human. When the chain can be
read again, `detent.recover(invoiceId)` asks it again and closes the payment
properly. If you checked the chain yourself, `detent.resolveStuck(invoiceId,
{ paid: true, transaction })` or `{ paid: false }` records what you found.

### Options

| Option | Default | |
|---|---|---|
| `journal` | — | Where state lives. `postgresJournal(sql)` in production. |
| `oracle` | none | Without one, an unclear settle can only be finished by the caller's retry, or ends `stuck`. |
| `signer` | none | Signs a hash-chained receipt for every delivered payment. |
| `staleMs` | 120 s | How long a claim may sit before its worker is presumed dead. Must exceed your slowest handler plus the facilitator timeout. |
| `replayWindowMs` | 10 min | How long a paid response stays collectable. `0` turns replay off. |
| `bindBody` | `false` | Make the JSON body part of what a payment bought, so a retry with a different body is refused. |
| `maxResponseBytes` | 256 KiB | Larger responses settle normally but are not stored for replay. |
| `schemes` | `["exact"]` | Schemes Detent journals. Others pass through untouched. |
| `onAlarm` | none | `settled_unrecorded`, `settlement_unresolved`, `stuck`, `journal_error`. Wire it to your pager. |

### `auth-capture`

The `auth-capture` scheme puts "charged only if delivered" on chain: money is
held in escrow, then captured, voided or refunded. What stays off chain is the
seller's record of each hold, and the store the SDK ships for it is in memory.
Lose it and the holds still exist, but the server no longer knows which it may
capture or must void.

```ts
import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/server";
import { migrateAuthCapture, postgresAuthorizedPaymentStorage } from "detent402/x402";

await migrateAuthCapture(sql);
new AuthCaptureEvmScheme({ storage: postgresAuthorizedPaymentStorage(sql) });
```

It is the SDK's `AuthorizedPaymentStorage` interface on Postgres, tested for
identical behaviour against the SDK's own store, for concurrent captures of one
hold, and for surviving a restart. It has not been exercised against a live
escrow contract.

## Limits

- **One flow.** Detent journals `exact` on the `authorization` flow (the
  default). A covered route configured to settle *before* its handler
  (`upfront`) is refused, uncharged: the SDK fires no hook when such a handler
  succeeds, so delivery cannot be observed there.
- **Handler side effects are yours.** The SDK runs your handler before the
  money moves. If the settle then fails, the response is withheld and nothing
  is charged, but whatever your handler already did has been done. Make it
  idempotent, or make the paid step the last one.
- **Replay returns JSON or HTML, with status 200.** That is what the SDK's
  replay path can carry. Other content types settle once and are recorded, but
  a retry gets `402 payment_already_used`.
- **Replay needs the token.** The route must declare `detent.declare()` and the
  client must echo server extensions. The official client does.
- **Declare `payment-identifier`, and have the client derive the identifier
  from the purchase.** When a settle's outcome is still unknown, `detent.http()`
  tells the caller to retry the same payment. Without it the caller gets the
  SDK's 402, which invites a new signature, and a client may sign again anyway.
  If the first payment then lands, that is two charges for one purchase — each
  matched by a good the caller can collect, but still two.
  With `payment-identifier` declared on the route, a second signature under
  the same identifier is refused until the first is resolved. That only helps
  if the retry carries the **same** identifier: the stock client sends none,
  and `appendPaymentIdentifierToExtensions(extensions)` called without an id
  generates a fresh random one each time, which Detent sees as a new purchase.
  Derive it from something stable, such as an order or invoice id.
  `purchasePaymentId` does that for the buyer's side:

  ```ts
  import { appendPaymentIdentifierToExtensions } from "@x402/extensions/payment-identifier";
  import { purchasePaymentId } from "detent402/x402";

  const payload = await client.createPaymentPayload(paymentRequired);
  appendPaymentIdentifierToExtensions(payload.extensions ?? {}, purchasePaymentId(orderId));
  ```

  Same order, same identifier, on every retry and after a restart. **Retry from
  the same wallet:** an identifier belongs to the wallet that paid, so the same
  order paid from another wallet is a new purchase. After 32 failed attempts by
  one wallet an identifier is refused with `payment_identifier_exhausted`. For
  payments whose payer Detent cannot read (anything but EIP-3009 and Permit2),
  all buyers share one set, so make those identifiers hard to guess. There, one
  completed purchase by someone else also blocks the identifier.
  Without a stable identifier, Detent cannot tell a re-signed purchase from a
  new one. (Thanks to [Selliksss](https://github.com/Selliksss), who caught
  this by running the demo.)
- **A request is method, path and query, unless you set `bindBody`.** Without
  it the body is not compared, so the same payment sent with a different body
  gets the first body's answer. Set it when the body says what is being sold.
- **Stored responses stay in the journal.** They are your callers' data at
  rest. Encrypt the volume, and purge old rows on your own schedule; there is
  no purge API yet.
- **The oracle covers EIP-3009.** Permit2 and non-EVM payments have none yet,
  so an unclear settle there waits for the caller's retry or ends `stuck`. If
  you write one, never answer `settled` from a used nonce alone: Permit2 nonces
  can be invalidated without paying, just as EIP-3009 ones can be cancelled.
  The oracle is only as honest as the RPC endpoint you give it.
- **Amounts must fit a safe integer** of atomic units. That is 9 billion USDC;
  an 18-decimal token overflows at 0.009 of a token and is refused.
- **Pinned to SDK behaviour.** Detent relies on the SDK passing one payload
  object through every hook of a request, and on its hook order. Both are
  pinned by tests against 2.30, 2.31 and 2.35; a future SDK that changes them fails the
  build here, not your payments silently.

## What is proven

`npm test` — 166 tests. No network, no server, no API keys. The Postgres suites
run a real PostgreSQL in-process via PGlite.

- **The bridge against the real SDK** — `@x402/fetch` signs real EIP-3009
  payments, `@x402/hono` serves them, and no test calls a Detent hook directly.
  Crash injection at every journal write; replay, forgery and
  `payment-identifier` races; a journal that goes down before the claim, before
  the settle and after it; the same suite over Postgres.
- **The strict gate** (below) — crash injection at every write, the published
  attack classes, bounded retry under repeated process death, double-entry
  accounting in the test facilitator so no test can pass by creating money.
- **Both ports as executable contracts** — 22 rules for a `Journal`, 20 for a
  `Facilitator`.

```bash
npm test          # everything above
npm run test:dist # build to JavaScript and import it the way a consumer does
npm run example   # the bridge on a real server, offline (see "See it work")
npm run demo      # a narrated walkthrough of the strict gate
```

---

## The strict gate

Detent began as a gate of its own, and that gate is still here: `quote()` opens
a priced invoice, `redeem()` takes a payment proof and either delivers or
leaves the caller uncharged. It settles **before** it produces and refunds if
production fails, which is the order to use on a rail where you control both
steps.

**It does not speak the x402 wire format.** It issues its own invoice ids and
takes its own proof shape; a stock x402 client cannot pay it. For x402, use the
bridge above. The gate remains the reference for the state machine, the place
the port contracts are defined, and the right tool for a non-x402 rail.

```ts
import { Detent, memoryJournal, hmacSigner } from "detent402";

const gate = new Detent<{ prompt: string }, { answer: string }>(
  { payTo: process.env.PAY_TO!, produceTimeoutMs: 12_000 },
  {
    journal: memoryJournal(),      // swap for postgresJournal(sql) in production
    facilitator: myFacilitator,    // your rail, behind the Facilitator port
    signer: hmacSigner(process.env.RECEIPT_SECRET!),
    producer: {
      async produce(req, ctx) {
        // Runs only after the money is durably settled.
        return { answer: await callModel(req.prompt, { signal: ctx.signal }) };
      },
    },
  },
);
```

### Its rules

1. **Journal before you act.** Every transition is durable before the side
   effect it authorises.
2. **Never produce before settlement is committed.** Checked by a test, not by
   convention.
3. **Never trust a negative answer from the payment network.** On any
   non-success the gate asks `statusOf(idempotencyKey)` and believes that.
4. **Every committed step has a compensating step.** Production fails after
   settlement: the money goes back. The refund fails too: `stuck`, and a human
   is paged.
5. **Exactly-once, by derived key.** The idempotency key is a hash of
   (invoice, payer, amount, request).
6. **Tamper-evident receipts.** Signed, and each commits to the one before.

```mermaid
stateDiagram-v2
    [*] --> quoted
    quoted --> verifying: proof presented
    quoted --> void: expired
    verifying --> settling: proof good
    verifying --> void: proof bad / replayed
    settling --> settled: money moved (confirmed)
    settling --> void: confirmed nothing moved
    settled --> producing: only path to compute
    producing --> producing: recovery retries, bounded
    producing --> delivered: good produced
    producing --> refunding: failed or timed out
    refunding --> refunded: money returned
    refunding --> stuck: refund failed - page a human
```

| State | Money | Good |
|---|---|---|
| `void` | nothing moved | not delivered |
| `delivered` | charged exactly once | delivered |
| `refunded` | net zero | not delivered |
| `stuck` | held, flagged | not delivered |
| `written_off` | never charged | delivered — *credit only* |

### Batched settlement

Some rails settle cheaply by batching: accepted now, final later. The gate
then has to choose between waiting for the batch and serving the caller on
credit. **Waiting is the default.** Serving early is opt-in and bounded:

```ts
new Detent({ payTo, credit: { maxOutstandingMicros: 5_000_000, maxPerPayerMicros: 500_000 } }, deps);
```

Credit relaxes only the seller's half of the promise — *delivered implies
paid* — and only up to a limit the seller chose. The caller's half is never
relaxed on any path. The limit check and the reservation are one atomic step;
the decision is journaled before any compute is spent; recovery never extends
new credit; and a test pins `credited` as the only state that reaches compute
before money is final. `gate.creditExposure()` reports what is outstanding.

This is the gate's own mechanism. It does not implement x402's
`batch-settlement` scheme.

## Conformance kit

The port contracts are executable, and each rule states what breaking it costs
in production:

```ts
import { runJournalConformance, runFacilitatorConformance, formatReport } from "detent402/conformance";

const report = await runJournalConformance({ create: async () => myJournal() });
console.log(formatReport(report, "myJournal"));
```

```
  FAIL  F20  a settlement is refunded at most once, whatever the key
          total refunded to the payer under two different refund keys
          (expected 24000, got 48000)
          why it matters: Refund idempotency keyed only on the refund key lets
          two different keys refund the same settlement twice.
```

No test framework and no assertion library; it returns a report rather than
throwing, so every violation surfaces at once. A check it cannot run is
reported as **skipped, never as passed**.

It cannot check anything that needs a fault injected into the network — a
dropped response, a settle that lands after reporting failure. Those paths are
covered by the crash and attack suites against the reference ledger.

Building it found real bugs: the Postgres journal reported a missing invoice
as a *retryable* conflict (`J16`); the reference ledger settled one invoice
with another's proof (`F10`/`F11`), refunded settlements that never happened
(`F18`/`F19`), and refunded one settlement twice under two keys (`F20`).

### Crash vectors for the x402 recovery spec

[`conformance/x402-recovery-control12.json`](conformance/x402-recovery-control12.json)
is a set of 29 crash vectors in the format proposed for control 12 of the x402
recovery extension: die before or after each journal write, restart, retry the
same payment, and record what happened, with charges counted on the rail. The
test suite regenerates and checks it on every run, so it cannot drift from the
code. [conformance/README.md](conformance/README.md) explains every field and
maps Detent's journal writes to the spec's names. Generating it found two
recovery gaps, both fixed.

## Postgres

```ts
import { postgresJournal, migrate } from "detent402";

await migrate(sql);
const journal = postgresJournal(sql);
```

Three guarantees are enforced by the schema rather than by application code:
history is append-only, `append` compare-and-sets on `seq` so two workers can
never both advance one invoice, and an invoice is opened by a primary-key
insert so it can be opened once. The bridge and the gate can share one journal;
each sweeps only its own invoices.

## More limits

- The test suite runs PGlite, which executes transactions one at a time. It
  cannot demonstrate a multi-connection race, so the credit limit's row lock
  and the `auth-capture` store's advisory lock rest on standard Postgres
  behaviour, not on something this suite proves.
- The in-memory journal is for tests and local development only.
- Receipts use HMAC, so a buyer needs the shared secret to verify. Swap in an
  asymmetric signer if third parties must verify alone.
- `stuck` needs a human. That is a feature, and it means you need an alert.
- The strict gate's `quote()` is unbounded: every call opens an invoice row.
  Rate-limit it at your edge.
- Node 20 or later.
- This is the seller's side of the seam. The buyer's side — spend policy,
  budget ceilings, an audit trail of what your agents bought — is the mirror
  image and is not built here.

## Moving from latch402

Detent is `latch402` 0.5.0 under a new name, plus the changes in the
[CHANGELOG](CHANGELOG.md). Your journal needs nothing: the database tables keep
their `latch_` names, so an existing Postgres journal and its receipts carry
over as they are.

| latch402 | detent |
|---|---|
| `npm install latch402` | `npm install detent402` |
| `"latch402"`, `"latch402/x402"`, `"latch402/conformance"` | `"detent402"`, `"detent402/x402"`, `"detent402/conformance"` |
| `latchX402(server, options)` | `detentX402(server, options)` |
| `X402Latch`, `X402LatchOptions` | `X402Detent`, `X402DetentOptions` |
| `LatchError`, `isLatchError` | `DetentError`, `isDetentError` |
| error codes `latch_unavailable`, `latch_unsupported_payment` | `detent_unavailable`, `detent_unsupported_payment` |
| 402 extension `latch` | `detent` |
| demo folder `.latch-demo/` | `.detent-demo/` (the demo moves it for you) |

## License

Built by Azzam ([@Hitek-cel](https://github.com/Hitek-cel)). MIT. See [SECURITY.md](SECURITY.md) to report a vulnerability and
[CHANGELOG.md](CHANGELOG.md) for what changed.
