# The detent402 row for the x402-once bench

[x402-once](https://github.com/mokshupadhyay/x402-once) has a benchmark: a
seller loses 30% of its responses, a buyer retries, and `Transfer` events on
the chain say how often it was charged. `detent402-seller.patch` adds a seller
that runs `detent402`, promised in x402-foundation/x402#3438. It is written
against x402-once commit `9a8b25d`.

[`results-local-anvil.md`](results-local-anvil.md) is a run on a **local test
chain** (anvil), with the 0.7.0 code in this repository. It is not a Base
Sepolia run, and its numbers should not be quoted next to the author's.

| 100 purchases, 30% faults | Delivered | Transfers | Charged twice | Paid, not delivered |
|---|---|---|---|---|
| stock client, stock seller | 98 | 121 | 19 | 2 |
| stock client, detent402 seller | 98 | 121 | 19 | 2 |
| x402-once, stock seller | 81 | 100 | 0 | 19 |
| x402-once, detent402 seller | 94 | 94 | 0 | 0 |

- **With the stock client, Detent changes nothing.** That client signs a new
  payment on every retry and sends no `payment-identifier`, so each retry is a
  new purchase. No seller can tell otherwise.
- **With a client that re-sends its payment, nobody pays for nothing.** Every
  payment that settled was delivered.
- **The 6 undelivered purchases were not charged.** The seller dropped the
  connection after the handler ran and before it settled, like a crash. Detent
  answers `409`, retry later, until the claim is stale (`staleMs`, 120 s). The
  bench retries at once, and not on a `409`. The author's replaying seller
  delivers these, because it holds no claim and simply runs the request again.

To run it:

```bash
git clone https://github.com/mokshupadhyay/x402-once && cd x402-once
git apply path/to/detent402-seller.patch
npm ci && npm i --no-save detent402@0.7.0 && npm run build
node bench/run.mjs --network local --purchases 100 --seed bench-2
```
