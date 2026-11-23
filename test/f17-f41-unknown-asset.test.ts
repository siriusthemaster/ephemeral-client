// Bug bounty F17 (Hilmi, Finding 3b, 29 Oct 2026, Low) and F41 (Rusdi, 30 Oct and 2 Nov 2026, Info), client 0.2.12-beta.
// F17: tokenInfo turned a balanceOf that failed into 0n, so a token the address holds read as an empty one. Since
// 0.2.12 the balance is null (unknown), never zero.
// F41: the app passed H5 `assetUnknown` as a boolean while paymentView returns a reason ('unread', 'unseen', 'nft'),
// and withdrawChecks tested `=== true`: anyone who passed the reason as the code comment says got "ok" instead of
// the warning or block. Since 0.2.12 any reason counts as unknown, and the app passes the real state. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Hex, PublicClient } from 'viem';
import { tokenInfo } from '../src/lib/io';
import { H5_OWN_GAS, withdrawChecks, type GuardInput } from '../src/lib/guards';
import { paymentView, type Funding } from '../src/lib/funding';

const T = '0x9999999999999999999999999999999999999999' as Address;
const HOLDER = '0x1111111111111111111111111111111111111111' as Address;

const client = (fn: Record<string, () => unknown>) =>
  ({ readContract: async ({ functionName }: { functionName: string }) => fn[functionName]() }) as unknown as PublicClient;

test('F17: a balanceOf that reverts or returns junk is unknown (null), not zero', async () => {
  const down = await tokenInfo(client({ symbol: () => 'TKN', decimals: () => 6, balanceOf: () => { throw new Error('reverted'); } }), T, HOLDER);
  assert.equal(down.balance, null);
  assert.equal(down.symbol, 'TKN');
  const junk = await tokenInfo(client({ symbol: () => 'TKN', decimals: () => 6, balanceOf: () => 'nope' }), T, HOLDER);
  assert.equal(junk.balance, null);
  const ok = await tokenInfo(client({ symbol: () => 'TKN', decimals: () => 6, balanceOf: () => 2_500_000n }), T, HOLDER);
  assert.equal(ok.balance, 2_500_000n);
  assert.equal(ok.formatted, '2.5');
  const zero = await tokenInfo(client({ symbol: () => 'TKN', decimals: () => 6, balanceOf: () => 0n }), T, HOLDER);
  assert.equal(zero.balance, 0n, 'a real zero stays zero');
});

const base: GuardInput = {
  destination: '0x6666666666666666666666666666666666666666',
  stealthAddress: HOLDER,
  walletAddress: '0x3333333333333333333333333333333333333333',
  payers: ['0x4444444444444444444444444444444444444444'],
  payerKnown: true,
  ownStealthAddresses: [HOLDER],
  usedDestinations: [],
  historyComplete: true,
  receivedAt: 0,
  isToken: false,
  hasGas: true,
  now: 10 * 3600_000,
};
const h5 = (g: Partial<GuardInput>) => withdrawChecks({ ...base, ...g }).find((c) => c.id === 'H5')!;

test('F41: the reason paymentView returns, passed as it is, makes H5 treat the payment as a possible token', () => {
  for (const reason of ['unread', 'unseen', 'nft'] as const) {
    assert.equal(h5({ assetUnknown: reason }).level, 'warn', reason);
    assert.equal(h5({ assetUnknown: reason, hasGas: false }).level, 'block', reason);
  }
  assert.equal(h5({ assetUnknown: true }).level, 'warn');
  for (const none of [null, false, undefined, ''] as const) assert.equal(h5({ assetUnknown: none }).text, H5_OWN_GAS, String(none));
});

test('F41: end to end from a payment view whose funding was not read', () => {
  const f = { eth: [], tokens: [], held: [], balance: null, nonce: null, payers: [], payersKnown: false, gap: 'unread', assetsRead: false, viaContract: false } as Funding;
  const v = paymentView([], f);
  assert.equal(v.assetUnknown, 'unread');
  assert.equal(h5({ assetUnknown: v.assetUnknown }).level, 'warn');
  assert.equal(h5({ assetUnknown: v.assetUnknown, hasGas: false }).level, 'block');
  void ('0x' as Hex);
});
