// D14 (bug bounty 19.10): H3 for token payments that leave a stealth address without its own transaction.
// A relayer (permit, transferWithAuthorization, a relayer the sender or a third party pays for) moves the token, so
// the address keeps nonce 0. Before the fix the client skipped every nonce 0 address and the loader called an empty
// query complete, so H3 said "a destination no other payment of yours went to" for a destination that one of your
// payments already went to. Cases A to E below: the H3 text must never be that false "unused" line.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { historyAddresses, loadWithdrawalHistory, type RpcLog, type TokenLogCheck } from '../src/lib/history';
import { destinationsFromHistory, withdrawChecks, type GuardInput } from '../src/lib/guards';
import { NETS } from '../src/lib/chains';

const net = NETS[0];
const S1 = '0x1111111111111111111111111111111111111111' as Hex; // token payment, moved out by a relayer, nonce 0
const S2 = '0x2222222222222222222222222222222222222222' as Hex; // another payment of the same user, being withdrawn now
const S3 = '0x3333333333333333333333333333333333333333' as Hex; // ETH payment withdrawn the normal way, nonce 1
const S4 = '0x4444444444444444444444444444444444444444' as Hex; // ETH announcement that never arrived (unpaid)
const X = '0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0' as Hex; // where the relayer sent S1's token
const Y = '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0' as Hex; // where S3 was withdrawn
const FRESH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Hex; // a destination nothing went to
const RELAYER = '0x9999999999999999999999999999999999999999';
const KEY = '0x7777777777777777777777777777777777777777' as Hex; // key wallet
const PAYER = '0x8888888888888888888888888888888888888888' as Hex;
const RELAY_TX = `0x${'ab'.repeat(32)}`;

const FALSE_UNUSED = 'H3: a destination no other payment of yours went to.';
const INCOMPLETE = 'H3: history incomplete. Past withdrawals could not be read, so this destination cannot be confirmed as unused.';
const COLLECTED = 'H3: you already sent another payment to this address. Collecting payments in one place links them.';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topic = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const transferLog = (tx: string, logIndex: number, from: string, to: string): RpcLog => ({
  transactionHash: tx,
  logIndex: `0x${logIndex.toString(16)}`,
  topics: [TRANSFER, topic(from), topic(to)],
});

/**
 * Blockscout as the client sees it. S1 signed nothing (the relayer sent the transaction), so its transactions list is
 * empty; its token transfer shows only when `indexed` is true. S3 sent one ETH transaction to Y.
 */
function explorer(opts: { indexed: boolean }) {
  globalThis.fetch = (async (u: string) => {
    const url = new URL(u);
    const p = url.pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/transactions`)) return json({ items: [], next_page_params: null });
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/token-transfers`))
      return json({
        items: opts.indexed ? [{ transaction_hash: RELAY_TX, log_index: 4, from: { hash: S1 }, to: { hash: X } }] : [],
        next_page_params: null,
      });
    if (p.endsWith(`/addresses/${S3.toLowerCase()}/transactions`))
      return json({ items: [{ from: { hash: S3 }, to: { hash: Y }, value: '5000', raw_input: '0x' }], next_page_params: null });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
}

/** The node: S1's relayed Transfer log is on chain (sent by the relayer, not by S1). */
const node = (logs: RpcLog[]): TokenLogCheck => ({
  node: {
    getCode: async () => '0x', // an address without code (0.2.11)
    blockNumber: async () => 2_000n,
    getLogs: async (q) =>
      logs.filter((l) => (l.topics ?? [])[1]?.toLowerCase() === (q.topics[1] ?? '').toLowerCase()),
  },
  fromBlock: 0n,
  firstBlock: { [S1.toLowerCase()]: 1_000n, [S2.toLowerCase()]: 1_200n, [S3.toLowerCase()]: 1_100n },
});
const relayed = [transferLog(RELAY_TX, 4, S1, X)];

/** Withdrawing S2 (a token payment with gas) to `destination`, everything else known and fine. */
const h3For = (destination: Hex, usedDestinations: Hex[], historyComplete: boolean) => {
  const g: GuardInput = {
    destination,
    stealthAddress: S2,
    walletAddress: KEY,
    payer: PAYER,
    payerKnown: true,
    ownStealthAddresses: [S1, S2, S3],
    usedDestinations,
    historyComplete,
    receivedAt: 0,
    isToken: true,
    hasGas: true,
    now: 10 * 3600_000,
  };
  return withdrawChecks(g).find((c) => c.id === 'H3')!;
};

// The rows of a scan, as the Payments card holds them after refresh().
const rows = [
  { stealthAddress: S1 }, // token payment: never marked unpaid, nonce 0
  { stealthAddress: S2 },
  { stealthAddress: S3, unpaid: false },
  { stealthAddress: S4, unpaid: true },
  { stealthAddress: S1.toUpperCase().replace('0X', '0x') as Hex }, // the same address seen twice
];
const nonces = { [S1.toLowerCase()]: 0, [S2.toLowerCase()]: 0, [S3.toLowerCase()]: 1 };

test('H3 case A: a token a relayer moved out of a nonce 0 address is read, and H3 flags its destination', async () => {
  explorer({ indexed: true });
  const query = historyAddresses(rows);
  assert.ok(query.includes(S1), 'the nonce 0 address is read');
  const r = await loadWithdrawalHistory(net, query, undefined, nonces, node(relayed), query);
  assert.equal(r.ok, true);
  assert.deepEqual(r.history, [{ from: S1, to: X }, { from: S3, to: Y }]);
  const used = destinationsFromHistory(query, r.history);
  assert.deepEqual(used.sort(), [X.toLowerCase(), Y.toLowerCase()].sort());
  const h3 = h3For(X, used, r.ok);
  assert.equal(h3.level, 'warn');
  assert.equal(h3.text, COLLECTED);
  assert.notEqual(h3.text, FALSE_UNUSED);
});

test('H3 case B: the relayed transfer is on chain but not in the explorer yet, so H3 says history incomplete', async () => {
  explorer({ indexed: false });
  const query = historyAddresses(rows);
  const r = await loadWithdrawalHistory(net, query, undefined, nonces, node(relayed), query);
  assert.equal(r.ok, false, 'the node shows a Transfer from S1 that the explorer lacks');
  const h3 = h3For(X, destinationsFromHistory(query, r.history), r.ok);
  assert.equal(h3.level, 'warn');
  assert.equal(h3.text, INCOMPLETE);
});

test('H3 case C: the old call site (nonce 0 skipped) reads nothing; with payments known that is incomplete, not unused', async () => {
  explorer({ indexed: true });
  globalThis.fetch = (async () => {
    throw new Error('no request for an empty query');
  }) as typeof fetch;
  const payments = historyAddresses([{ stealthAddress: S1 }, { stealthAddress: S2 }]);
  const oldQuery = payments.filter((a) => nonces[a.toLowerCase()] !== 0); // the 0.2.3-beta filter
  assert.deepEqual(oldQuery, []);
  const r = await loadWithdrawalHistory(net, oldQuery, undefined, nonces, node(relayed), payments);
  assert.deepEqual(r, { history: [], ok: false });
  const h3 = h3For(X, [], r.ok);
  assert.equal(h3.text, INCOMPLETE);
  assert.notEqual(h3.text, FALSE_UNUSED);
  // no payments at all: an empty query is complete (nothing to read), as before
  assert.deepEqual(await loadWithdrawalHistory(net, [], undefined, {}, node([]), []), { history: [], ok: true });
  assert.deepEqual(await loadWithdrawalHistory(net, []), { history: [], ok: true });
});

test('H3 case D: a nonce 0 token payment that never moved does not raise a false alarm', async () => {
  globalThis.fetch = (async () => json({ items: [], next_page_params: null })) as typeof fetch;
  const query = historyAddresses([{ stealthAddress: S1 }, { stealthAddress: S2 }]);
  const r = await loadWithdrawalHistory(net, query, undefined, { [S1.toLowerCase()]: 0, [S2.toLowerCase()]: 0 }, node([]), query);
  assert.equal(r.ok, true);
  assert.deepEqual(r.history, []);
  const h3 = h3For(FRESH, destinationsFromHistory(query, r.history), r.ok);
  assert.equal(h3.level, 'ok', 'truly unused, and the history really was read');
  assert.equal(h3.text, FALSE_UNUSED);
});

test('H3 case E: every payment address that holds or held funds is read; one left out makes the history incomplete', async () => {
  // selection: nonce 0 and nonce 1 addresses in, the unpaid ETH announcement out, duplicates once, junk ignored
  const query = historyAddresses([...rows, { stealthAddress: 'nope' as Hex }]);
  assert.deepEqual(query, [S1, S2, S3]);
  assert.ok(!query.includes(S4));
  explorer({ indexed: true });
  const partial = await loadWithdrawalHistory(net, [S2, S3], undefined, nonces, node(relayed), query);
  assert.equal(partial.ok, false, 'S1 was not read');
  assert.deepEqual(partial.history, [{ from: S3, to: Y }], 'keeps what did load');
  const h3 = h3For(X, destinationsFromHistory(query, partial.history), partial.ok);
  assert.equal(h3.text, INCOMPLETE);
  // the relayer itself never counts as one of ours: only transfers from our own addresses become destinations
  assert.ok(!destinationsFromHistory(query, [{ from: RELAYER, to: FRESH }]).includes(FRESH.toLowerCase() as Hex));
});
