// Bug bounty 27.10 (H3, Medium): the history loader recorded every ETH send with a value as a plain transfer to its
// `to`, without reading the calldata, and dropped a value-bearing contract creation (to = null) without counting it.
// A payment that left through a swap router (or any contract call) was then recorded only as a transfer to the router,
// and the history still read as complete, so H3 called any other destination unused. Since 0.2.10 an ETH send counts
// as a transfer only with empty calldata; with calldata, or without a `to`, it is unattributed and the history is
// incomplete. Scenarios A, B and C are the ones of the report. Mocked explorer and node, no network.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { loadWithdrawalHistory, type TokenLogCheck } from '../src/lib/history';
import { destinationsFromHistory, withdrawChecks } from '../src/lib/guards';
import { NETS } from '../src/lib/chains';

const net = NETS[0];
const S1 = '0x1111111111111111111111111111111111111111' as Hex;
const S2 = '0x2222222222222222222222222222222222222222' as Hex;
const ROUTER = '0xaaaa111111111111111111111111111111111111';
const D = '0xdddd00000000000000000000000000000000000d';
const EOA = '0xeeee00000000000000000000000000000000000e';
const SWAP_INPUT = '0x7ff36ab5000000000000000000000000dddd00000000000000000000000000000000000d';
const HASH = `0x${'c3'.repeat(32)}`;

const UNUSED = 'H3: a destination no other payment of yours went to.';
const INCOMPLETE = 'H3: history incomplete. Past withdrawals could not be read, so this destination cannot be confirmed as unused.';
const COLLECTED = 'H3: you already sent another payment to this address. Collecting payments in one place links them.';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Tx = { hash?: string; from: { hash: string }; to: { hash: string } | null; value: string; raw_input?: string };
/** Blockscout: S1 signed `tx`; S2 nothing; `/transactions/<hash>` answers from `details` (else 404). */
function explorer(tx: Tx, details: Record<string, unknown> = {}) {
  const seen: string[] = [];
  globalThis.fetch = (async (u: string) => {
    seen.push(u);
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S1}/transactions`)) return json({ items: [tx], next_page_params: null });
    const m = p.match(/\/transactions\/(0x[0-9a-f]{64})$/);
    if (m) return m[1] in details ? json(details[m[1]]) : json({ message: 'Not found' }, 404);
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
  return seen;
}
// a stub node: head at block 1000, no token logs on chain
const tokenLogs: TokenLogCheck = { node: { getCode: async () => '0x', blockNumber: async () => 1000n, getLogs: async () => [] }, fromBlock: 0n };
const load = () => loadWithdrawalHistory(net, [S1, S2], undefined, { [S1]: 1, [S2]: 0 }, tokenLogs, [S1, S2]);
const h3 = (history: { from: string; to: string }[], ok: boolean, destination = D) =>
  withdrawChecks({
    destination,
    stealthAddress: S2,
    walletAddress: '0x9999000000000000000000000000000000000099',
    payer: '0x8888000000000000000000000000000000000088',
    payerKnown: true,
    ownStealthAddresses: [S1, S2],
    usedDestinations: destinationsFromHistory([S1, S2], history),
    historyComplete: ok,
    isToken: false,
    hasGas: true,
    now: Date.now(),
  }).find((c) => c.id === 'H3')!;

test('scenario A: 1 ETH sent to a router with swap calldata is unattributed: history incomplete, never unused', async () => {
  explorer({ from: { hash: S1 }, to: { hash: ROUTER }, value: '1000000000000000000', raw_input: SWAP_INPUT });
  const r = await load();
  assert.equal(r.ok, false);
  assert.deepEqual(r.history, [{ from: S1, to: ROUTER }], 'the router itself still counts as a destination');
  const c = h3(r.history, r.ok);
  assert.equal(c.level, 'warn');
  assert.equal(c.text, INCOMPLETE);
  assert.equal(h3(r.history, r.ok, ROUTER).text, COLLECTED, 'the router is a known destination');
});

test('scenario B: a contract creation that carries 0.5 ETH (to = null) is unattributed: history incomplete', async () => {
  explorer({ from: { hash: S1 }, to: null, value: '500000000000000000', raw_input: '0x' });
  const r = await load();
  assert.equal(r.ok, false);
  assert.deepEqual(r.history, []);
  assert.equal(h3(r.history, r.ok).text, INCOMPLETE);
  // a creation with init code and value: the same
  explorer({ from: { hash: S1 }, to: null, value: '1', raw_input: '0x6080604052' });
  assert.equal((await load()).ok, false);
});

test('scenario C (control): the same swap calldata with value 0 stays incomplete (the 25 Oct path)', async () => {
  explorer({ from: { hash: S1 }, to: { hash: ROUTER }, value: '0', raw_input: SWAP_INPUT });
  const r = await load();
  assert.equal(r.ok, false);
  assert.equal(h3(r.history, r.ok).text, INCOMPLETE);
});

test('control: ETH to an EOA with empty calldata stays a plain transfer; the history is complete', async () => {
  for (const raw_input of ['0x', '0X', '']) {
    explorer({ from: { hash: S1 }, to: { hash: EOA }, value: '1000', raw_input });
    const r = await load();
    assert.equal(r.ok, true, `raw_input ${JSON.stringify(raw_input)}`);
    assert.deepEqual(r.history, [{ from: S1, to: EOA }]);
    assert.equal(h3(r.history, r.ok).text, UNUSED, 'a fresh destination is unused');
    assert.equal(h3(r.history, r.ok, EOA).text, COLLECTED, 'the EOA is a known collector');
  }
});

test('calldata missing from the list: read from /transactions/<hash>; unreadable or a call = incomplete', async () => {
  // the list lacks raw_input, the transaction detail says it was a plain send
  let seen = explorer({ hash: HASH, from: { hash: S1 }, to: { hash: EOA }, value: '1000' }, { [HASH]: { raw_input: '0x' } });
  let r = await load();
  assert.equal(r.ok, true);
  assert.ok(seen.some((u) => u.endsWith(`/transactions/${HASH}`)), 'the detail was read');
  // the detail shows calldata: a contract call
  explorer({ hash: HASH, from: { hash: S1 }, to: { hash: ROUTER }, value: '1000' }, { [HASH]: { raw_input: SWAP_INPUT } });
  r = await load();
  assert.equal(r.ok, false);
  // no detail (404): the input cannot be read, so fail closed
  seen = explorer({ hash: HASH, from: { hash: S1 }, to: { hash: EOA }, value: '1000' });
  r = await load();
  assert.equal(r.ok, false);
  assert.deepEqual(r.history, [{ from: S1, to: EOA }], 'what loaded is kept');
  // no hash and no input at all: nothing to read it from
  explorer({ from: { hash: S1 }, to: { hash: EOA }, value: '1000' });
  assert.equal((await load()).ok, false);
});

test('a value send someone else signed (not this address) is not judged by its calldata', async () => {
  // the explorer filter is "from", but an item from another sender must not change the result for this address
  globalThis.fetch = (async (u: string) => {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S1}/transactions`))
      return json({
        items: [
          { from: { hash: S1 }, to: { hash: EOA }, value: '1', raw_input: '0x' },
          { from: { hash: ROUTER }, to: { hash: S1 }, value: '5', raw_input: SWAP_INPUT },
        ],
        next_page_params: null,
      });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
  const r = await load();
  assert.equal(r.ok, true);
});
