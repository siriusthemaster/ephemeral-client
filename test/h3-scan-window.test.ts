// Bug bounty 21.10 (Low, @0x123van): H3 and the scan window. The scan looked back 30 days by default. A payment older
// than that was not found, so its address was missing from ownStealthAddresses and its withdrawal from
// usedDestinations, while the loader still reported the history it was given as complete. H3 then said "a destination
// no other payment of yours went to" for a destination an older payment had already gone to. The fix: any range other
// than "all" counts as incomplete history and marks our own addresses partial (scanCoverage), and the default range
// is "all". Cases A, B, C and E of the report below; the H3 text must never be the false "unused" line.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { historyAddresses, loadWithdrawalHistory, type TokenLogCheck } from '../src/lib/history';
import {
  DEFAULT_SCAN_RANGE,
  SCAN_RANGES,
  destinationsFromHistory,
  scanCoverage,
  scanDays,
  withdrawChecks,
  type GuardInput,
  type ScanRange,
} from '../src/lib/guards';
import { NETS } from '../src/lib/chains';

const net = NETS[0];
const DAY = 86_400_000;
const NOW = 100 * DAY;
const OLD = '0x1111111111111111111111111111111111111111' as Hex; // received 45 days ago, withdrawn to X
const RECENT = '0x3333333333333333333333333333333333333333' as Hex; // received 10 days ago, withdrawn to Y
const NEW = '0x2222222222222222222222222222222222222222' as Hex; // received 2 days ago, being withdrawn now
const X = '0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0' as Hex;
const Y = '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0' as Hex;
const FRESH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Hex;
const KEY = '0x7777777777777777777777777777777777777777' as Hex;
const PAYER = '0x8888888888888888888888888888888888888888' as Hex;

const FALSE_UNUSED = 'H3: a destination no other payment of yours went to.';
const INCOMPLETE = 'H3: history incomplete. Past withdrawals could not be read, so this destination cannot be confirmed as unused.';
const COLLECTED = 'H3: you already sent another payment to this address. Collecting payments in one place links them.';
const MERGE = 'H3: this is another of your stealth addresses. Merging payments links them.';

/** Every payment of the user, as the chain holds them. */
const payments = [
  { stealthAddress: OLD, timestamp: NOW - 45 * DAY },
  { stealthAddress: RECENT, timestamp: NOW - 10 * DAY },
  { stealthAddress: NEW, timestamp: NOW - 2 * DAY },
];
/** The payments a scan over `range` finds: only those inside the window. */
const scanned = (range: ScanRange) => {
  const days = scanDays(range);
  return payments.filter((p) => days === null || p.timestamp >= NOW - days * DAY);
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Blockscout: OLD sent one ETH transaction to X, RECENT one to Y, NEW nothing yet. No token transfers. */
function explorer() {
  globalThis.fetch = (async (u: string) => {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${OLD.toLowerCase()}/transactions`))
      return json({ items: [{ from: { hash: OLD }, to: { hash: X }, value: '5000', raw_input: '0x' }], next_page_params: null });
    if (p.endsWith(`/addresses/${RECENT.toLowerCase()}/transactions`))
      return json({ items: [{ from: { hash: RECENT }, to: { hash: Y }, value: '7000', raw_input: '0x' }], next_page_params: null });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
}
const nonces = { [OLD.toLowerCase()]: 1, [RECENT.toLowerCase()]: 1, [NEW.toLowerCase()]: 0 };
const node: TokenLogCheck = { node: { getCode: async () => '0x', blockNumber: async () => 2_000n, getLogs: async () => [] }, fromBlock: 0n };

/** What the Payments card does after a scan over `range`: read the withdrawals of every payment it found. */
async function afterScan(range: ScanRange) {
  explorer();
  const own = historyAddresses(scanned(range));
  const r = await loadWithdrawalHistory(net, own, undefined, nonces, node, own);
  return { own, used: destinationsFromHistory(own, r.history), loaded: r.ok };
}

/** H3 for withdrawing NEW to `destination`, everything else known and fine. */
const h3 = (destination: Hex, own: Hex[], used: Hex[], cover: { historyComplete: boolean; ownPartial?: boolean }) => {
  const g: GuardInput = {
    destination,
    stealthAddress: NEW,
    walletAddress: KEY,
    payer: PAYER,
    payerKnown: true,
    ownStealthAddresses: own,
    usedDestinations: used,
    ...cover,
    receivedAt: NOW - 2 * DAY,
    isToken: false,
    hasGas: true,
    now: NOW,
  };
  return withdrawChecks(g).find((c) => c.id === 'H3')!;
};

test('H3 scan window case A: a 30 day scan leaves an older payment out; H3 warns history incomplete, not unused', async () => {
  const s = await afterScan('30');
  assert.ok(!s.own.includes(OLD), 'the 45 day old payment is outside the window');
  assert.equal(s.loaded, true, 'every payment the scan found was read, so the loader alone says complete');
  assert.ok(!s.used.includes(X.toLowerCase() as Hex), 'X is unknown to this scan');
  // the 0.2.4-beta wiring (historyComplete = loader result) gave the false line: this is the reported bug
  assert.equal(h3(X, s.own, s.used, { historyComplete: s.loaded }).text, FALSE_UNUSED);
  const fixed = h3(X, s.own, s.used, scanCoverage('30', s.loaded));
  assert.equal(fixed.level, 'warn');
  assert.equal(fixed.text, INCOMPLETE);
  for (const r of ['7', '90'] as ScanRange[]) assert.deepEqual(scanCoverage(r, true), { historyComplete: false, ownPartial: true }, r);
});

test('H3 scan window case B: with the range "all", the older payment is found and H3 warns that X was used', async () => {
  const s = await afterScan('all');
  assert.deepEqual(s.own, [OLD, RECENT, NEW]);
  assert.equal(s.loaded, true);
  assert.deepEqual(scanCoverage('all', s.loaded), { historyComplete: true, ownPartial: false });
  const c = h3(X, s.own, s.used, scanCoverage('all', s.loaded));
  assert.equal(c.level, 'warn');
  assert.equal(c.text, COLLECTED);
  // still fail safe: "all" with a history that did not load is incomplete
  assert.equal(h3(FRESH, s.own, s.used, scanCoverage('all', false)).text, INCOMPLETE);
  // and no false alarm: a destination nothing went to, after a full scan and a full read, is unused
  const fresh = h3(FRESH, s.own, s.used, scanCoverage('all', s.loaded));
  assert.equal(fresh.level, 'ok');
  assert.equal(fresh.text, FALSE_UNUSED);
});

test('H3 scan window case C: a destination used inside the window warns, whatever the range', async () => {
  for (const r of ['30', '90', 'all'] as ScanRange[]) {
    const s = await afterScan(r);
    assert.ok(s.own.includes(RECENT), r);
    const c = h3(Y, s.own, s.used, scanCoverage(r, s.loaded));
    assert.equal(c.level, 'warn', r);
    assert.equal(c.text, COLLECTED, r);
  }
  // RECENT (10 days old) is outside a 7 day window: like case A, incomplete rather than unused
  const s7 = await afterScan('7');
  assert.equal(h3(Y, s7.own, s7.used, scanCoverage('7', s7.loaded)).text, INCOMPLETE);
});

test('H3 scan window case E: the default range is everything, so the older payment is in the check without any setting', async () => {
  assert.equal(DEFAULT_SCAN_RANGE, 'all');
  assert.equal(scanDays(DEFAULT_SCAN_RANGE), null, 'null = scan every announcement');
  assert.deepEqual(
    SCAN_RANGES.map((r) => r.value),
    ['7', '30', '90', 'all'],
    '7, 30 and 90 days stay selectable',
  );
  assert.equal(SCAN_RANGES.find((r) => r.value === 'all')?.label, 'Everything');
  assert.deepEqual([scanDays('7'), scanDays('30'), scanDays('90'), scanDays('bogus')], [7, 30, 90, null]);
  const s = await afterScan(DEFAULT_SCAN_RANGE);
  const c = h3(X, s.own, s.used, scanCoverage(DEFAULT_SCAN_RANGE, s.loaded));
  assert.equal(c.level, 'warn');
  assert.equal(c.text, COLLECTED);
  assert.notEqual(c.text, FALSE_UNUSED);
});

test('H3 scan window: our own addresses are partial in a limited range, so merging into an older one is never "unused"', async () => {
  const s = await afterScan('30');
  // withdrawing to OLD itself merges two payments; the 30 day scan does not know OLD is ours
  const c = h3(OLD, s.own, s.used, scanCoverage('30', s.loaded));
  assert.equal(c.level, 'warn');
  assert.equal(c.text, INCOMPLETE);
  // ownPartial alone is enough, even if a caller reports the withdrawal history as complete
  assert.equal(h3(OLD, s.own, s.used, { historyComplete: true, ownPartial: true }).text, INCOMPLETE);
  // left out, ownPartial means "not partial", as for callers before 0.2.5-beta
  assert.equal(h3(FRESH, s.own, s.used, { historyComplete: true }).text, FALSE_UNUSED);
  const all = await afterScan('all');
  assert.equal(h3(OLD, all.own, all.used, scanCoverage('all', all.loaded)).text, MERGE);
});
