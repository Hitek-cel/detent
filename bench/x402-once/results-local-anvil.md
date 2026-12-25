# Benchmark: local anvil chain (31337), real x402 facilitator and seller code

Run 2026-12-24T18:32:28.709Z. 100 purchases per row, 2 retries on a dropped connection or 5xx, fault seed `bench-2`, price 0.001 USDC.

## No faults (sanity check)

| Client | Delivered | Transfers on chain | Items charged twice | Extra transfers | Paid, not delivered | …and told so | …naming the tx | Median ms |
|---|---|---|---|---|---|---|---|---|
| stock @x402/fetch | 100/100 | 100 | 0 | 0 | 0 | 0 | 0 | 1070 |
| x402-once | 100/100 | 100 | 0 | 0 | 0 | 0 | 0 | 1062 |

## 30% of paid requests hit a fault; seller does not replay

| Client | Delivered | Transfers on chain | Items charged twice | Extra transfers | Paid, not delivered | …and told so | …naming the tx | Median ms |
|---|---|---|---|---|---|---|---|---|
| stock @x402/fetch | 98/100 | 121 | 19 | 21 | 2 | 0 | 0 | 1068 |
| x402-once | 81/100 | 100 | 0 | 0 | 19 | 19 | 19 | 1063 |

## 30% of paid requests hit a fault; seller replays a settled payment

| Client | Delivered | Transfers on chain | Items charged twice | Extra transfers | Paid, not delivered | …and told so | …naming the tx | Median ms |
|---|---|---|---|---|---|---|---|---|
| stock @x402/fetch | 98/100 | 121 | 19 | 21 | 2 | 0 | 0 | 1078 |
| x402-once | 100/100 | 100 | 0 | 0 | 0 | 0 | 0 | 1072 |

## 30% of paid requests hit a fault; seller runs detent402

| Client | Delivered | Transfers on chain | Items charged twice | Extra transfers | Paid, not delivered | …and told so | …naming the tx | Median ms |
|---|---|---|---|---|---|---|---|---|
| stock @x402/fetch | 98/100 | 121 | 19 | 21 | 2 | 0 | 0 | 1077 |
| x402-once | 94/100 | 94 | 0 | 0 | 0 | 0 | 0 | 1071 |
