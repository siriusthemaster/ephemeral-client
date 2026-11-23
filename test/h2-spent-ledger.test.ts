// Bug bounty 29.10 and 30.10 (client 0.2.11-beta), H2 after a withdrawal. Once a payment address had sent a
// transaction (nonce > 0), readFunding called the payers known as soon as the ETH the explorer listed came to at least
// the balance. After a withdrawal the balance is small, so the earlier payment alone was enough: a later payment that
// the explorer had not listed yet left its payer out, and H2 said "not the payer" for a withdrawal back to it.
// Since 0.2.11 everything in and out must add up to the balance exactly (in = balance + values sent + fees, every nonce
// accounted for), else the gap is `spent` and H2 stays locked; and the app reads the payment again right before it
// signs a withdrawal (guards.ts recheck).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther, type Hex } from 'viem';
import { readFunding, type ExplorerIn, type FundingReader } from '../src/lib/funding';
import * as guards from '../src/lib/guards';
import { withdrawChecks, type GuardInput } from '../src/lib/guards';

const S = '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a' as Hex; // the payment address
const P1 = '0x1111111111111111111111111111111111111111' as Hex; // paid first
const P2 = '0x2222222222222222222222222222222222222222' as Hex; // paid after the withdrawal
const FRESH = '0x6666666666666666666666666666666666666666' as Hex; // where the first withdrawal went
const KEY = '0x7777777777777777777777777777777777777777' as Hex;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const ANN = h(1);
const PAY1 = h(2);
const OUT1 = h(3);
const PAY2 = h(4);
const OUT2 = h(5);

type Tx = { from: Hex; to: Hex | null; value: bigint; block: bigint; nonce?: number; fee?: bigint; ok?: boolean };

/** A mocked chain and explorer. `listedIn` = what the explorer lists as incoming, `listedOut` = what it lists as sent. */
function reader(c: { balance: bigint; nonce: number; txs: Record<string, Tx>; listedIn: Hex[]; listedOut?: Hex[] | 'down' }): FundingReader {
  return {
    head: async () => 10_000n,
    balance: async () => c.balance,
    nonce: async () => c.nonce,
    getLogs: async () => [],
    tx: async (hash) => {
      const t = c.txs[hash];
      return t ? { from: t.from, to: t.to, value: t.value, blockNumber: t.block, nonce: t.nonce ?? 0 } : null;
    },
    succeeded: async (hash) => (c.txs[hash] ? c.txs[hash].ok !== false : null),
    receipt: async (hash) => {
      const t = c.txs[hash];
      return t ? { success: t.ok !== false, fee: t.fee ?? 0n, logs: [] } : null;
    },
    blockTxs: async () => [],
    tokenBalance: async () => {
      throw new Error('no token');
    },
    explorer: async () =>
      c.listedIn.map((tx): ExplorerIn => ({ tx, from: c.txs[tx].from, value: c.txs[tx].value, internal: false })),
    explorerOut: async () => {
      if (c.listedOut === 'down') throw new Error('explorer down');
      return c.listedOut ?? [];
    },
  };
}

const FEE = parseEther('0.0001');
const txs: Record<string, Tx> = {
  [ANN]: { from: P1, to: null, value: 0n, block: 100n },
  [PAY1]: { from: P1, to: S, value: parseEther('1'), block: 101n },
  // the first withdrawal: almost everything to FRESH, signed by S (nonce 0), leaves 0.0009 behind
  [OUT1]: { from: S, to: FRESH, value: parseEther('0.999'), block: 200n, nonce: 0, fee: FEE },
  // later, P2 pays the same address again
  [PAY2]: { from: P2, to: S, value: parseEther('0.3'), block: 300n },
};
const rest = parseEther('1') - parseEther('0.999') - FEE; // 0.0009
const now = rest + parseEther('0.3');

async function fund(listedIn: Hex[], listedOut: Hex[] | 'down' | undefined, more: Record<string, Tx> = {}, nonce = 1, balance = now) {
  const r = reader({ balance, nonce, txs: { ...txs, ...more }, listedIn, listedOut });
  return (await readFunding(r, [{ address: S, announcements: [{ txHash: ANN, caller: P1, blockNumber: 100n }] }], { startBlock: 0n }))[S.toLowerCase()];
}

const guard = (destination: Hex, f: { payers: Hex[]; payersKnown: boolean }): GuardInput => ({
  destination,
  stealthAddress: S,
  walletAddress: KEY,
  payers: f.payers,
  payerKnown: f.payersKnown,
  ownStealthAddresses: [S],
  usedDestinations: [FRESH],
  historyComplete: true,
  receivedAt: 0,
  isToken: false,
  hasGas: true,
  now: 10 * 3600_000,
});
const h2 = (destination: Hex, f: { payers: Hex[]; payersKnown: boolean }) => withdrawChecks(guard(destination, f)).find((c) => c.id === 'H2')!;

test('F08: after a withdrawal, an explorer that has not listed a later payment yet does not count as complete', async () => {
  // the explorer lists P1's payment and the withdrawal, not P2's payment yet
  const f = await fund([PAY1], [OUT1]);
  assert.equal(f.payersKnown, false, 'in (1 ETH) - out (0.999 + fee) is not the balance (0.3009)');
  assert.equal(f.gap, 'spent');
  assert.ok(!f.payers.includes(P2.toLowerCase() as Hex));
  // so H2 stays locked for P2, the real payer of what is on the address now
  assert.equal(h2(P2, f).level, 'block');
  assert.notEqual(h2(P2, f).text, 'H2: not the payer.');
});

test('F08: once the explorer lists the later payment, in and out add up exactly and P2 is a payer', async () => {
  const f = await fund([PAY1, PAY2], [OUT1]);
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.ok(f.payers.includes(P2.toLowerCase() as Hex));
  assert.equal(h2(P2, f).level, 'block');
  assert.equal(h2(P2, f).text, 'H2: this address paid you. Sending the payment back links both ends.');
  assert.equal(h2('0x8888888888888888888888888888888888888888', f).level, 'ok');
});

test('F08: what the address sent must be read in full: no list, a list that is down, a missing nonce', async () => {
  for (const [name, out, nonce] of [
    ['no list of what it sent', undefined, 1],
    ['the list is down', 'down', 1],
    ['nonce 2 but one transaction listed', [OUT1], 2],
  ] as [string, Hex[] | 'down' | undefined, number][]) {
    const f = await fund([PAY1, PAY2], out, {}, nonce);
    assert.equal(f.payersKnown, false, name);
    assert.equal(f.gap, 'spent', name);
  }
  // a transaction the explorer lists that the node shows from someone else is not ours to count
  const f = await fund([PAY1, PAY2], [OUT1, PAY2]);
  assert.equal(f.payersKnown, true, String(f.gap));
  // two listed transactions with the same nonce: not a valid history
  const dup = await fund([PAY1, PAY2], [OUT1, OUT2], { [OUT2]: { from: S, to: FRESH, value: 0n, block: 210n, nonce: 0, fee: 0n } }, 1);
  assert.equal(dup.payersKnown, false);
});

test('F08: a reverted transaction the address sent costs its fee and moves no value', async () => {
  const failed: Tx = { from: S, to: FRESH, value: parseEther('0.0005'), block: 250n, nonce: 1, fee: FEE, ok: false };
  const f = await fund([PAY1, PAY2], [OUT1, OUT2], { [OUT2]: failed }, 2, now - FEE);
  assert.equal(f.payersKnown, true, String(f.gap));
  // counting its value as sent would not add up
  const wrong = await fund([PAY1, PAY2], [OUT1, OUT2], { [OUT2]: failed }, 2, now - FEE - parseEther('0.0005'));
  assert.equal(wrong.payersKnown, false);
});

test('F08: right before signing, the payment read again decides: a new block or an unconfirmed warning stops it', () => {
  const recheck = guards.recheck;
  assert.equal(typeof recheck, 'function');
  const shown = withdrawChecks(guard(P2, { payers: [P1], payersKnown: true }));
  assert.equal(guards.blocking(shown), false, 'on screen, P2 looked like a fresh destination');
  // read again: P2 has paid in the meantime
  const fresh = withdrawChecks(guard(P2, { payers: [P1, P2], payersKnown: true }));
  assert.match(recheck(shown, fresh) ?? '', /^Stopped before signing, nothing was sent\. H2: this address paid you/);
  // still reading who paid: stops too
  assert.match(recheck(shown, withdrawChecks(guard(P2, { payers: [P1], payersKnown: false }))) ?? '', /H2: still reading who paid you/);
  // a warning that was not on screen stops; the same checks go ahead
  const noHistory = withdrawChecks({ ...guard(P2, { payers: [P1], payersKnown: true }), historyComplete: false });
  assert.match(recheck(shown, noHistory) ?? '', /changed since it was read\. H3: history incomplete/);
  assert.equal(recheck(shown, withdrawChecks(guard(P2, { payers: [P1], payersKnown: true }))), null);
  assert.equal(recheck(noHistory, noHistory), null, 'a warning that was shown and confirmed does not stop it');
});

test('F08: the app reads the payment again before it signs a withdrawal, ETH and token alike', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.equal((app.match(/const why = await (props\.)?freshProblem\(\);\s*\n\s*if \(why\) \{/g) ?? []).length, 2);
  assert.match(app, /recheck\(checks, checksFor\(fresh,/);
  assert.match(app, /explorerOut: blockscoutOutgoing\(bs\)/);
});
