import type { SettlementOracle, SettlementProbe } from "./types.ts";

/** `authorizationState(address,bytes32)` — the EIP-3009 view that says whether a nonce was used. */
const AUTHORIZATION_STATE = "0xe94a0102";
/** `AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)` — emitted when it is. */
const AUTHORIZATION_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";

/** `AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)` — used up, nothing moved. */
const AUTHORIZATION_CANCELED = "0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81";
/** `Transfer(address indexed from, address indexed to, uint256 value)`. */
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** How far past a payment's deadline the chain must be before "unused" means "never". Covers shallow reorgs. */
const DEADLINE_MARGIN_S = 30;

type Log = { address?: unknown; topics?: unknown; data?: unknown; logIndex?: unknown; transactionHash?: unknown; removed?: unknown };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const HEX = /^0x[0-9a-fA-F]+$/;

/**
 * A settlement oracle for EIP-3009 payments (x402 `exact` on EVM, the USDC
 * default), answered by the token contract itself.
 *
 * A facilitator's settle response can be lost, time out, or simply be wrong.
 * The token contract cannot. Read-only calls, no key, no dependency.
 *
 * `authorizationState(payer, nonce)` alone is not enough. It says the nonce was
 * used, and the buyer can use it without paying: by cancelling it, or by
 * signing it again to pay someone else. So:
 *
 *   - Unused, and the chain's own clock is past the deadline: `cannot_land`.
 *     Unused before that: `pending`. The state is read at the very block whose
 *     time is checked, so neither a node that lags nor a wrong local clock can
 *     close a payment that still might land.
 *   - Used: the transaction is found and must show the token moving at least
 *     the price from the payer to the seller under this authorization. If it
 *     shows a cancellation or another payment instead, `cannot_land`. If it
 *     cannot be found, or is not clear, this throws: nothing is released on a
 *     guess.
 *
 * Finding the transaction needs `eth_getLogs`, searched from when the payment
 * arrived, in chunks of `logRangeBlocks` (public RPCs cap the range,
 * some at 100) and at most `maxLogCalls` of them. An endpoint without it can
 * still close unpaid payments, but not confirm a paid one.
 *
 * `rpcUrls` maps a CAIP-2 network to a JSON-RPC endpoint, e.g.
 * `{ "eip155:8453": "https://your-provider.example/key" }`. Check that it serves
 * `eth_getLogs`; https://mainnet.base.org refused it on 2026-12-24. Use one you trust:
 * a lying node is a lying oracle.
 */
export function eip3009Oracle(config: {
  rpcUrls: Readonly<Record<string, string>>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  logRangeBlocks?: number;
  maxLogCalls?: number;
}): SettlementOracle {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 5_000;
  const logRange = Math.max(1, Math.floor(config.logRangeBlocks ?? 100));
  const maxLogCalls = Math.max(1, Math.floor(config.maxLogCalls ?? 40));

  function check(probe: SettlementProbe): string {
    if (probe.method !== "eip3009") {
      throw new Error(`eip3009Oracle cannot answer for transfer method "${probe.method}"`);
    }
    const url = config.rpcUrls[probe.network];
    if (!url) throw new Error(`eip3009Oracle has no RPC URL for network "${probe.network}"`);
    if (!ADDRESS.test(probe.asset)) throw new Error("eip3009Oracle: asset is not an EVM address");
    if (!ADDRESS.test(probe.payer)) throw new Error("eip3009Oracle: payer is not an EVM address");
    if (!BYTES32.test(probe.nonce)) throw new Error("eip3009Oracle: nonce is not 32 bytes");
    return url;
  }

  /** One retry: public endpoints drop the odd call, and a payment must not end `stuck` over one. */
  async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
    try {
      return await call(url, method, params);
    } catch {
      await new Promise<void>((done) => setTimeout(done, 200));
      return call(url, method, params);
    }
  }

  async function call(url: string, method: string, params: unknown[]): Promise<unknown> {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`eip3009Oracle: RPC answered HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`eip3009Oracle: RPC error: ${body.error.message ?? "unknown"}`);
    return body.result;
  }

  const word = (hex: string) => "0x" + hex.slice(2).toLowerCase().padStart(64, "0");

  async function block(url: string, tag: string): Promise<{ n: number; t: number }> {
    const b = (await rpc(url, "eth_getBlockByNumber", [tag, false])) as { number?: unknown; timestamp?: unknown } | null;
    if (!b || typeof b.number !== "string" || typeof b.timestamp !== "string" || !HEX.test(b.number) || !HEX.test(b.timestamp)) {
      throw new Error("eip3009Oracle: malformed block");
    }
    return { n: Number(BigInt(b.number)), t: Number(BigInt(b.timestamp)) };
  }

  /** What the transaction that used up this authorization actually did. */
  async function judge(url: string, probe: SettlementProbe): Promise<"settled" | "cannot_land"> {
    const event = await findEvent(url, probe, [AUTHORIZATION_USED, AUTHORIZATION_CANCELED], true);
    if (!event) throw new Error("eip3009Oracle: the authorization was used, but its transaction was not found");
    if (event.topic === AUTHORIZATION_CANCELED) return "cannot_land";

    const receipt = (await rpc(url, "eth_getTransactionReceipt", [event.tx])) as { status?: unknown; logs?: unknown } | null;
    if (!receipt || receipt.status !== "0x1" || !Array.isArray(receipt.logs)) {
      throw new Error("eip3009Oracle: malformed receipt");
    }
    const logs = (receipt.logs as Log[])
      .filter((l) => String(l.address).toLowerCase() === probe.asset.toLowerCase())
      .map((l) => ({ index: Number(l.logIndex), data: String(l.data), topics: topicsOf(l) }))
      .sort((a, b) => a.index - b.index);
    const at = logs.findIndex(
      (l) => l.topics[0] === AUTHORIZATION_USED && l.topics[1] === word(probe.payer) && l.topics[2] === probe.nonce.toLowerCase(),
    );
    // The token marks the authorization, then moves the money, so the transfer
    // is its very next log. Any other transfer in the transaction belongs to
    // something else, and a buyer can put one there.
    const moved = at < 0 ? undefined : logs[at + 1];
    if (!moved || moved.topics[0] !== TRANSFER || moved.topics[1] !== word(probe.payer) || !BYTES32.test(moved.data)) {
      throw new Error("eip3009Oracle: could not tell what the authorization paid for");
    }
    const paidSeller = moved.topics[2] === word(probe.payTo) && BigInt(moved.data) >= BigInt(probe.amountMicros);
    return paidSeller ? "settled" : "cannot_land";
  }

  const topicsOf = (log: Log): string[] => (Array.isArray(log.topics) ? log.topics.map((x) => String(x).toLowerCase()) : []);

  const oracle = (async (probe) => {
    const url = check(probe);
    if (!ADDRESS.test(probe.payTo)) throw new Error("eip3009Oracle: payTo is not an EVM address");
    if (!Number.isSafeInteger(probe.amountMicros) || probe.amountMicros < 0) throw new Error("eip3009Oracle: bad amount");
    const head = await block(url, "latest");
    const data = AUTHORIZATION_STATE + word(probe.payer).slice(2) + probe.nonce.slice(2).toLowerCase();
    const result = await rpc(url, "eth_call", [{ to: probe.asset, data }, "0x" + head.n.toString(16)]);
    // Anything but one clean 32-byte word is not an answer. An empty "0x" is
    // what a call to a non-contract returns, and must never read as "unused".
    if (typeof result !== "string" || !BYTES32.test(result)) {
      throw new Error("eip3009Oracle: RPC returned a malformed result");
    }
    if (BigInt(result) !== 0n) return judge(url, probe);
    return head.t >= probe.expiresAt / 1000 + DEADLINE_MARGIN_S ? "cannot_land" : "pending";
  }) as SettlementOracle;

  /**
   * The event that used up this authorization. Searches the payment's own time
   * window; with `toHead`, up to the newest block when that fits the call
   * limit, because an authorization can be cancelled after it expires.
   */
  async function findEvent(
    url: string,
    probe: SettlementProbe,
    kinds: string[],
    toHead: boolean,
  ): Promise<{ tx: string; topic: string } | null> {

    // Map the payment's time window to blocks, from the chain's own recent pace.
    const head = await block(url, "latest");
    const back = Math.min(1_000, head.n);
    const past = back > 0 ? await block(url, "0x" + (head.n - back).toString(16)) : head;
    const secondsPerBlock = back > 0 && head.t > past.t ? (head.t - past.t) / back : 2;
    const endS = Math.min(probe.expiresAt / 1000, head.t);
    // A start after the end (a bad openedAt) would search nothing: clamp it.
    const startS = Math.min(endS, (probe.openedAt ?? probe.expiresAt - 3_600_000) / 1000);
    const span = Math.max(0, (endS - startS) / secondsPerBlock);
    const pad = Math.ceil(20 + span * 0.1);
    const windowEnd = Math.min(head.n, head.n - Math.floor((head.t - endS) / secondsPerBlock) + pad);
    const from = Math.max(0, head.n - Math.ceil((head.t - startS) / secondsPerBlock) - pad);
    const to = toHead && Math.ceil((head.n - from + 1) / logRange) <= maxLogCalls ? head.n : windowEnd;
    if (to < from || Math.ceil((to - from + 1) / logRange) > maxLogCalls) return null;

    const topics = [kinds.length === 1 ? kinds[0]! : kinds, word(probe.payer), probe.nonce.toLowerCase()];
    for (let lo = from; lo <= to; lo += logRange) {
      const hi = Math.min(to, lo + logRange - 1);
      const logs = await rpc(url, "eth_getLogs", [
        { address: probe.asset, topics, fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16) },
      ]);
      if (!Array.isArray(logs)) throw new Error("eip3009Oracle: malformed logs");
      for (const log of logs as Log[]) {
        const t = topicsOf(log);
        if (log.removed === true || !kinds.includes(t[0] ?? "") || t[1] !== topics[1] || t[2] !== topics[2]) continue;
        if (typeof log.transactionHash === "string" && BYTES32.test(log.transactionHash)) {
          return { tx: log.transactionHash, topic: t[0]! };
        }
      }
    }
    return null;
  }

  oracle.findTransaction = async (probe) =>
    (await findEvent(check(probe), probe, [AUTHORIZATION_USED], false))?.tx ?? null;

  return oracle;
}
