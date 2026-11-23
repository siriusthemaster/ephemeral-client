// Bug bounty 22.10 (client 0.2.8-beta): H3 and tokens that leave no standard Transfer log.
// The loader built the destination set only from the explorer's ETH sends (value not 0), its token transfers and the
// node's Transfer logs. A token withdrawal from a stealth address where the token emits no Transfer log, or a Transfer
// with non-indexed arguments, added nothing, yet the loader returned ok, so H3 said "a destination no other payment of
// yours went to" although another payment already went there. Now every zero-value call is read from its calldata
// (transfer, transferFrom from the address), anything else is incomplete history, and a token is checked (contract
// code, a standard Transfer log for the payment) before Withdraw is offered for it.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import {
  ERC20_TRANSFER,
  ERC20_TRANSFER_FROM,
  checkToken,
  loadWithdrawalHistory,
  tokenCallRecipient,
  type RpcLog,
  type TokenCheck,
  type TokenLogCheck,
  type TokenReader,
} from '../src/lib/history';
import { NON_STANDARD_TOKEN, blocking, destinationsFromHistory, warnings, withdrawChecks, type GuardInput } from '../src/lib/guards';
import { NETS } from '../src/lib/chains';

const net = NETS[0];
const S1 = '0x1111111111111111111111111111111111111111' as Hex; // payment 1: its token was withdrawn to X
const S2 = '0x2222222222222222222222222222222222222222' as Hex; // payment 2: being withdrawn now
const X = '0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0' as Hex; // where payment 1 went
const Y = '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0' as Hex;
const OTHER = '0x5555555555555555555555555555555555555555';
const FRESH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Hex; // a destination nothing went to
const NT = '0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a' as Hex; // a token contract
const KEY = '0x7777777777777777777777777777777777777777' as Hex;
const PAYER = '0x8888888888888888888888888888888888888888' as Hex;
const TX = `0x${'ab'.repeat(32)}`;

const FALSE_UNUSED = 'H3: a destination no other payment of yours went to.';
const INCOMPLETE = 'H3: history incomplete. Past withdrawals could not be read, so this destination cannot be confirmed as unused.';
const COLLECTED = 'H3: you already sent another payment to this address. Collecting payments in one place links them.';
const NON_STANDARD_H3 =
  'H3: unknown or non-standard token. Its transfers may not show in public history, so this destination cannot be confirmed as unused.';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const topic = (a: string) => `0x${word(a)}`;
const transferInput = (to: string, amount = 1000n) => `${ERC20_TRANSFER}${word(to)}${word(amount.toString(16))}`;
const transferFromInput = (from: string, to: string, amount = 1000n) => `${ERC20_TRANSFER_FROM}${word(from)}${word(to)}${word(amount.toString(16))}`;

type Row = { hash?: string; to: string | null; value: string; raw_input?: string };
/** Blockscout: S1 signed `txs`; its token transfers are `transfers`; `/transactions/<hash>` answers from `details`. */
function explorer(txs: Row[], transfers: unknown[] = [], details: Record<string, unknown> = {}) {
  const seen: string[] = [];
  globalThis.fetch = (async (u: string) => {
    seen.push(u);
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/transactions`))
      return json({ items: txs.map((t) => ({ ...t, from: { hash: S1 }, to: t.to ? { hash: t.to } : null })), next_page_params: null });
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/token-transfers`)) return json({ items: transfers, next_page_params: null });
    const m = p.match(/\/transactions\/(0x[0-9a-f]{64})$/);
    if (m) return m[1] in details ? json(details[m[1]]) : json({ message: 'Not found' }, 404);
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
  return seen;
}

/** The node: returns the logs a real eth_getLogs would for [Transfer, from]: three or more topics, topic 1 matching. */
const node = (logs: RpcLog[]): TokenLogCheck => ({
  node: {
    getCode: async () => '0x', // an address without code (0.2.11)
    blockNumber: async () => 2_000n,
    getLogs: async (q) =>
      logs.filter((l) => (l.topics ?? [])[0] === q.topics[0] && (l.topics ?? [])[1]?.toLowerCase() === (q.topics[1] ?? '').toLowerCase()),
  },
  fromBlock: 0n,
});

const STANDARD: TokenCheck = { hasCode: true, standardTransfer: true };
/** H3 for withdrawing payment S2 to `destination` with everything else known and fine. */
function checksFor(destination: string, used: Hex[], complete: boolean, extra: Partial<GuardInput> = {}) {
  return withdrawChecks({
    destination,
    stealthAddress: S2,
    walletAddress: KEY,
    payer: PAYER,
    payerKnown: true,
    ownStealthAddresses: [S1, S2],
    usedDestinations: used,
    historyComplete: complete,
    receivedAt: 0,
    isToken: false,
    hasGas: true,
    gasFrom: [], // 0.2.10: the gas was read and came from no linked wallet
    now: 10 * 3600_000,
    ...extra,
  });
}
const h3 = (c: ReturnType<typeof withdrawChecks>) => c.find((x) => x.id === 'H3')!;

// ------------------------------------------------------------------ the two event shapes of the report

test('regression, token without a Transfer log: the withdrawal is read from its calldata, H3 flags the destination', async () => {
  // S1 signed transfer(X) on NT; NT emitted nothing, so the explorer has no token transfer and the node no log
  explorer([{ hash: TX, to: NT, value: '0', raw_input: transferInput(X) }]);
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.history, [{ from: S1, to: X.toLowerCase() }]);
  const used = destinationsFromHistory([S1, S2], r.history);
  assert.deepEqual(used, [X.toLowerCase()]);
  const c = h3(checksFor(X, used, r.ok));
  assert.equal(c.level, 'warn');
  assert.equal(c.text, COLLECTED);
  assert.notEqual(c.text, FALSE_UNUSED);
});

test('regression, Transfer with non-indexed arguments: the node log does not match, the calldata still does', async () => {
  // NT logs Transfer(from, to, value) with all three arguments in data: one topic only, so neither the explorer nor
  // the node query on [Transfer, from] finds it
  const nonIndexed: RpcLog = {
    address: NT,
    transactionHash: TX,
    logIndex: '0x0',
    topics: [TRANSFER],
    data: `0x${word(S1)}${word(X)}${word('3e8')}`,
  };
  const n = node([nonIndexed]);
  assert.deepEqual(await n.node.getLogs({ fromBlock: 0n, toBlock: 2_000n, topics: [TRANSFER as Hex, topic(S1) as Hex] }), []);
  explorer([{ hash: TX, to: NT, value: '0', raw_input: transferInput(X) }]);
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, n, [S1]);
  assert.equal(r.ok, true);
  const used = destinationsFromHistory([S1, S2], r.history);
  assert.deepEqual(used, [X.toLowerCase()]);
  assert.equal(h3(checksFor(X, used, r.ok)).text, COLLECTED);
  // the same withdrawal made with transferFrom(S1, X) counts the same way
  explorer([{ hash: TX, to: NT, value: '0', raw_input: transferFromInput(S1, X) }]);
  const r2 = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, n, [S1]);
  assert.equal(r2.ok, true);
  assert.equal(h3(checksFor(X, destinationsFromHistory([S1, S2], r2.history), r2.ok)).text, COLLECTED);
});

test('regression: a zero-value call that cannot be attributed makes the history incomplete, never unused', async () => {
  const cases: { name: string; row: Row; details?: Record<string, unknown> }[] = [
    { name: 'approve (another selector)', row: { hash: TX, to: NT, value: '0', raw_input: `0x095ea7b3${word(OTHER)}${word('ff')}` } },
    { name: 'transfer cut short', row: { hash: TX, to: NT, value: '0', raw_input: `${ERC20_TRANSFER}${word(X)}` } },
    { name: 'transferFrom of someone else', row: { hash: TX, to: NT, value: '0', raw_input: transferFromInput(OTHER, X) } },
    { name: 'contract creation', row: { hash: TX, to: null, value: '0', raw_input: '0x6080' } },
    { name: 'no calldata and no detail (404)', row: { hash: TX, to: NT, value: '0' } },
    { name: 'no calldata, no transaction hash', row: { to: NT, value: '0' } },
    { name: 'detail without calldata', row: { hash: TX, to: NT, value: '0' }, details: { [TX]: { hash: TX } } },
  ];
  for (const k of cases) {
    explorer([k.row], [], k.details ?? {});
    const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
    assert.equal(r.ok, false, k.name);
    const c = h3(checksFor(FRESH, destinationsFromHistory([S1, S2], r.history), r.ok));
    assert.equal(c.text, INCOMPLETE, k.name);
  }
});

test('0.2.18 (bug bounty 11 Nov): a zero-value plain transaction names a past destination, it does not leave the history incomplete', async () => {
  for (const input of ['0x', '']) {
    explorer([{ hash: TX, to: OTHER, value: '0', raw_input: input }], [], {});
    const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
    assert.equal(r.ok, true, `input ${JSON.stringify(input)}`);
    const used = destinationsFromHistory([S1, S2], r.history);
    assert.ok(used.some((a) => a.toLowerCase() === OTHER.toLowerCase()), 'the zero-value recipient counts as used');
  }
});

// ------------------------------------------------------------------ the decoding path

test('decoding: transfer and transferFrom from the sender give the recipient; everything else is null', () => {
  assert.equal(tokenCallRecipient(S1, transferInput(X)), X.toLowerCase());
  assert.equal(tokenCallRecipient(S1.toUpperCase().replace('0X', '0x'), transferInput(X).toUpperCase().replace('0X', '0x')), X.toLowerCase());
  assert.equal(tokenCallRecipient(S1, transferInput(X) + 'cafe'), X.toLowerCase(), 'trailing bytes are ignored, as by the token');
  assert.equal(tokenCallRecipient(S1, transferFromInput(S1, Y)), Y.toLowerCase());
  assert.equal(tokenCallRecipient(S1, transferFromInput(OTHER, Y)), null, 'not our tokens');
  assert.equal(tokenCallRecipient(S1, `0x095ea7b3${word(X)}${word('1')}`), null, 'approve');
  assert.equal(tokenCallRecipient(S1, '0x'), null);
  assert.equal(tokenCallRecipient(S1, ERC20_TRANSFER), null, 'selector only');
  assert.equal(tokenCallRecipient(S1, `${ERC20_TRANSFER}${word(X)}`), null, 'amount missing');
  assert.equal(tokenCallRecipient(S1, `${ERC20_TRANSFER}${'ff'.repeat(12)}${X.slice(2)}${word('1')}`), null, 'dirty address word');
  assert.equal(tokenCallRecipient(S1, `${transferInput(X)}0`), null, 'odd length');
  assert.equal(tokenCallRecipient(S1, 'a9059cbb' + word(X) + word('1')), null, 'no 0x');
  assert.equal(tokenCallRecipient(S1, undefined), null);
  assert.equal(tokenCallRecipient(S1, null), null);
});

test('decoding: calldata missing from the list is read from the transaction itself', async () => {
  const seen = explorer([{ hash: TX, to: NT, value: '0' }], [], { [TX]: { hash: TX, raw_input: transferInput(Y) } });
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
  assert.equal(r.ok, true);
  assert.deepEqual(destinationsFromHistory([S1, S2], r.history), [Y.toLowerCase()]);
  assert.ok(seen.some((u) => u === `https://eth.blockscout.com/api/v2/transactions/${TX}`));
});

test('ETH and relayed paths: a plain value send adds its recipient, one with calldata is incomplete (0.2.10), a transfer to us is ignored', async () => {
  // a plain ETH send (no calldata) counts as an ETH send to `to`
  explorer([{ hash: TX, to: Y, value: '5000', raw_input: '0x' }]);
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.history, [{ from: S1, to: Y }]);
  // 0.2.10: ETH sent with calldata is a contract call; `to` is kept, but where the ETH ended up cannot be read from it
  explorer([{ hash: TX, to: Y, value: '5000', raw_input: '0xdeadbeef' }]);
  const call = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
  assert.equal(call.ok, false, 'a value-bearing contract call makes the history incomplete');
  assert.deepEqual(call.history, [{ from: S1, to: Y }]);
  // a transfer between two of our own addresses stays out of the destinations (H3 flags those as merges)
  explorer([{ hash: TX, to: NT, value: '0', raw_input: transferInput(S2) }]);
  const own = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([]), [S1]);
  assert.equal(own.ok, true);
  assert.deepEqual(destinationsFromHistory([S1, S2], own.history), []);
});

// ------------------------------------------------------------------ control: a standard token

test('control, standard token: explorer row, node log and calldata agree; one destination, H3 ok for a fresh one', async () => {
  explorer(
    [{ hash: TX, to: NT, value: '0', raw_input: transferInput(X) }],
    [{ transaction_hash: TX, log_index: 2, from: { hash: S1 }, to: { hash: X } }],
  );
  const log: RpcLog = { address: NT, transactionHash: TX, logIndex: '0x2', topics: [TRANSFER, topic(S1), topic(X)], data: `0x${word('3e8')}` };
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, node([log]), [S1]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.history, [{ from: S1, to: X }], 'the calldata adds nothing the explorer already listed');
  const used = destinationsFromHistory([S1, S2], r.history);
  assert.equal(h3(checksFor(X, used, r.ok, { isToken: true, token: STANDARD })).text, COLLECTED);
  const fresh = checksFor(FRESH, used, r.ok, { isToken: true, token: STANDARD });
  assert.equal(h3(fresh).level, 'ok');
  assert.equal(h3(fresh).text, FALSE_UNUSED);
  assert.ok(!fresh.some((c) => c.id === 'token'), 'no token line for a confirmed standard token');
  assert.equal(blocking(fresh), false);
  assert.deepEqual(warnings(fresh), []);
});

// ------------------------------------------------------------------ token validation before Withdraw

/** A node for checkToken: `code` at NT, `logs` for any query (filtered by emitter only when `byAddress`). */
function reader(opts: { code?: string | null | Error; logs?: RpcLog[] | Error; head?: bigint }) {
  const calls: { address: string; fromBlock: bigint; toBlock: bigint; topics: (string | null)[] }[] = [];
  const r: TokenReader = {
    getCode: async () => {
      if (opts.code instanceof Error) throw opts.code;
      return opts.code === null ? undefined : (opts.code ?? '0x6080604052');
    },
    getLogs: async (q) => {
      calls.push(q);
      if (opts.logs instanceof Error) throw opts.logs;
      return opts.logs ?? [];
    },
    blockNumber: async () => opts.head ?? 1_000_000n,
  };
  return { r, calls };
}
const inLog = (extra: Partial<RpcLog> = {}): RpcLog => ({
  address: NT,
  transactionHash: TX,
  logIndex: '0x1',
  topics: [TRANSFER, topic(PAYER), topic(S2)],
  data: `0x${word('de0b6b3a7640000')}`,
  ...extra,
});

test('token check: code and a standard Transfer log to the payment address, read around the announcement block', async () => {
  const { r, calls } = reader({ logs: [inLog()] });
  assert.deepEqual(await checkToken(r, NT, S2, 500_000n), { hasCode: true, standardTransfer: true });
  assert.ok(calls.length >= 1);
  for (const c of calls) {
    assert.equal(c.address, NT);
    assert.deepEqual(c.topics, [TRANSFER, null, topic(S2)]);
  }
  assert.equal(calls[0].fromBlock, 500_000n - 7_200n);
  assert.equal(calls.at(-1)!.toBlock, 500_000n + 7_200n);
  // a recent payment reads up to the head only
  const recent = reader({ logs: [inLog()], head: 500_100n });
  await checkToken(recent.r, NT, S2, 500_000n);
  assert.equal(recent.calls.at(-1)!.toBlock, 500_100n);
});

test('token check: no log, a non-indexed Transfer, a foreign emitter or an odd log are not standard; H3 warns', async () => {
  const shapes: { name: string; logs: RpcLog[] }[] = [
    { name: 'no log at all', logs: [] },
    { name: 'non-indexed Transfer', logs: [inLog({ topics: [TRANSFER], data: `0x${word(PAYER)}${word(S2)}${word('1')}` })] },
    { name: 'another emitter', logs: [inLog({ address: OTHER })] },
    { name: 'ERC-721 shape (4 topics)', logs: [inLog({ topics: [TRANSFER, topic(PAYER), topic(S2), topic('1')], data: '0x' })] },
    { name: 'to someone else', logs: [inLog({ topics: [TRANSFER, topic(PAYER), topic(OTHER)] })] },
    { name: 'removed by a reorg', logs: [inLog({ removed: true })] },
    { name: 'amount not one word', logs: [inLog({ data: '0x' })] },
  ];
  for (const s of shapes) {
    const { r } = reader({ logs: s.logs });
    const check = await checkToken(r, NT, S2, 500_000n);
    assert.deepEqual(check, { hasCode: true, standardTransfer: false }, s.name);
    const c = checksFor(FRESH, [], true, { isToken: true, token: check });
    assert.equal(h3(c).level, 'warn', s.name);
    assert.equal(h3(c).text, NON_STANDARD_H3, s.name);
    assert.deepEqual(
      c.filter((x) => x.id === 'token').map((x) => [x.level, x.text]),
      [['warn', NON_STANDARD_TOKEN]],
      s.name,
    );
    assert.equal(blocking(c), false, `${s.name}: a warning, confirmed by the user, not a block`);
  }
  assert.equal(NON_STANDARD_TOKEN, 'Unknown or non-standard token: withdrawing it may link payments.');
});

test('token check: no contract code blocks Withdraw; an unreadable node never confirms anything', async () => {
  for (const code of ['0x', null]) {
    const check = await checkToken(reader({ code, logs: [inLog()] }).r, NT, S2, 500_000n);
    assert.deepEqual(check, { hasCode: false, standardTransfer: false });
    const c = checksFor(FRESH, [], true, { isToken: true, token: check });
    assert.equal(c.find((x) => x.id === 'token')!.level, 'block');
    assert.equal(blocking(c), true);
    assert.notEqual(h3(c).level, 'ok');
  }
  const noCode = await checkToken(reader({ code: new Error('down') }).r, NT, S2, 500_000n);
  assert.deepEqual(noCode, { hasCode: null, standardTransfer: null });
  assert.equal(blocking(checksFor(FRESH, [], true, { isToken: true, token: noCode })), true);
  const noLogs = await checkToken(reader({ logs: new Error('down') }).r, NT, S2, 500_000n);
  assert.deepEqual(noLogs, { hasCode: true, standardTransfer: null });
  assert.equal(h3(checksFor(FRESH, [], true, { isToken: true, token: noLogs })).text, NON_STANDARD_H3);
  // a token withdrawal with no token check at all is blocked outright
  assert.equal(blocking(checksFor(FRESH, [], true, { isToken: true })), true);
});

test('H3 is never ok for a token not confirmed as standard, whatever else is known', () => {
  for (const standardTransfer of [false, null, undefined])
    for (const hasCode of [true, false, null])
      for (const historyComplete of [true, false])
        for (const d of [FRESH, X, S1]) {
          const c = checksFor(d, [X], historyComplete, { isToken: true, token: { hasCode, standardTransfer } });
          assert.notEqual(h3(c).level, 'ok', JSON.stringify({ standardTransfer, hasCode, historyComplete, d }));
        }
  // an ETH withdrawal does not look at the token at all
  assert.equal(h3(checksFor(FRESH, [], true, { token: { hasCode: false, standardTransfer: false } })).level, 'ok');
});
