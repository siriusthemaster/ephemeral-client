// Bug bounty 29.10 and 30.10 (client 0.2.11-beta), H3 history reads.
// F21 (rest of it): an ETH send with no calldata counted as a transfer to its recipient. When that recipient is a
//   contract (a forwarder that passes the ETH on in its receive function), where the ETH ended up cannot be read from
//   the send. Since 0.2.11 such a send keeps its recipient but makes the history incomplete.
// F23: a payment address with code (an EIP-7702 delegation made outside the app, or a smart account) can send ETH in a
//   call a relayer pays for: no transaction of its own, no log. Its history now always counts as incomplete.
// F24: the loader read the node's head once, before asking the explorer. A transfer relayed for the address after that
//   read and not indexed yet was on neither side of the check. The head is now read after the explorer answered.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { loadWithdrawalHistory, type RpcLog, type TokenLogCheck } from '../src/lib/history';
import { NETS } from '../src/lib/chains';

const net = NETS[0];
const S1 = '0x1111111111111111111111111111111111111111' as Hex; // a payment address
const FWD = '0xf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0' as Hex; // a contract that forwards ETH it receives
const Y = '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0' as Hex; // a plain address (no code)
const X = '0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0' as Hex; // where a relayed token went
const RELAY_TX = `0x${'ab'.repeat(32)}`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topic = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const DELEGATED = `0xef0100${'42'.repeat(20)}`; // EIP-7702 delegation designator

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Blockscout: S1 sent one plain ETH transaction to `to` (none when `to` is null); no token transfers indexed. */
function explorer(to: Hex | null, onTokens?: () => void) {
  globalThis.fetch = (async (u: string) => {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/transactions`))
      return json({ items: to ? [{ hash: `0x${'cd'.repeat(32)}`, from: { hash: S1 }, to: { hash: to }, value: '5000', raw_input: '0x' }] : [], next_page_params: null });
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/token-transfers`)) onTokens?.();
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
}

function node(o: { code?: Record<string, string>; codeDown?: boolean; logs?: (RpcLog & { block: bigint })[]; head?: () => bigint } = {}): TokenLogCheck {
  return {
    node: {
      blockNumber: async () => (o.head ? o.head() : 1_000n),
      getCode: async (a) => {
        if (o.codeDown) throw new Error('rpc down');
        return o.code?.[a.toLowerCase()] ?? '0x';
      },
      getLogs: async (q) =>
        (o.logs ?? []).filter(
          (l) => l.block >= q.fromBlock && l.block <= q.toBlock && (l.topics ?? [])[1]?.toLowerCase() === (q.topics[1] ?? '').toLowerCase(),
        ),
    },
    fromBlock: 0n,
    firstBlock: { [S1.toLowerCase()]: 50n },
  };
}

test('F21: plain ETH sent to a contract keeps its recipient but leaves the history incomplete', async () => {
  explorer(FWD);
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node({ code: { [FWD.toLowerCase()]: '0x6080604052' } }), [S1]);
  assert.equal(r.ok, false, 'the forwarder may have passed the ETH on to anyone');
  assert.deepEqual(r.history, [{ from: S1, to: FWD }]);
  // the same send to an address without code is a complete history
  explorer(Y);
  const plain = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node(), [S1]);
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.history, [{ from: S1, to: Y }]);
  // code that cannot be read counts as code
  explorer(Y);
  const down = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node({ codeDown: true }), [S1]);
  assert.equal(down.ok, false);
});

test('F23: a payment address with code (an EIP-7702 delegation) never has a complete history', async () => {
  explorer(null);
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 0 }, node({ code: { [S1.toLowerCase()]: DELEGATED } }), [S1]);
  assert.equal(r.ok, false, 'a relayer can move ETH out through its code without a transaction or a log');
  explorer(null);
  const plain = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 0 }, node(), [S1]);
  assert.equal(plain.ok, true);
});

test('F24: a transfer relayed while the explorer was asked is checked against the head read after it answered', async () => {
  let asked = false;
  explorer(null, () => {
    asked = true;
  });
  const relayed = { transactionHash: RELAY_TX, logIndex: '0x0', topics: [TRANSFER, topic(S1), topic(X)], block: 1_001n };
  const r = await loadWithdrawalHistory(
    net,
    [S1],
    undefined,
    { [S1]: 0 },
    // the relayed transfer lands in block 1,001: after a head read before the explorer (1,000), before one after it
    node({ logs: [relayed], head: () => (asked ? 1_001n : 1_000n) }),
    [S1],
  );
  assert.equal(r.ok, false, 'the node shows a transfer from S1 that the explorer has not indexed yet');
});
