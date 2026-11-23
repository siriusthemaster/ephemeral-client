// 0.2.19 (bug bounty sweep 23 Nov 2026): sweep receipt status (#116, #26), H2 through a contract blocks (#59, #48, #55),
// registry answers for both forms of an address (#61, #118) and for scheme 0 (#23, read in io.ts registeredMap).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { withdrawChecks, H1_REGISTRY_UNREAD, H2_VIA_CONTRACT, l1Of, type GuardInput } from '../src/lib/guards';
import { withdrawTokenThenRest, TokenWithdrawStop, TOKEN_PROBLEM } from '../src/lib/io';

const KEY = '0x1111111111111111111111111111111111111111' as Hex;
const DEST = '0x2222222222222222222222222222222222222222' as Hex;
const SA = '0x3333333333333333333333333333333333333333' as Hex;
const PAYER = '0x4444444444444444444444444444444444444444' as Hex;

const base = (over: Partial<GuardInput> = {}): GuardInput => ({
  destination: DEST,
  stealthAddress: SA,
  walletAddress: KEY,
  registrants: [],
  payers: [PAYER],
  payerKnown: true,
  ownStealthAddresses: [SA],
  usedDestinations: [],
  historyComplete: true,
  isToken: false,
  hasGas: true,
  now: 0,
  ...over,
});
const h = (id: string, g: GuardInput) => withdrawChecks(g).find((c) => c.id === id)!;

test('#59 #48: a payment that came through a contract blocks H2 (it warned before)', () => {
  const c = h('H2', base({ payerViaContract: true }));
  assert.equal(c.level, 'block');
  assert.equal(c.text, H2_VIA_CONTRACT);
  assert.equal(h('H2', base()).level, 'ok');
});

test('#61 #118: the registry answer counts for the alias form and the L1 form of the destination', () => {
  const alias = l1Of(DEST);
  assert.equal(h('H1', base({ registered: { [alias.toLowerCase()]: true } })).level, 'block', 'L1 twin registered');
  // with the registrant list unread, the destination passes only when both forms were read and have no meta-address
  const both = { [DEST.toLowerCase()]: false, [alias.toLowerCase()]: false };
  assert.equal(h('H1', base({ registrants: null, registered: both })).level, 'ok');
  assert.equal(h('H1', base({ registrants: null, registered: { [DEST.toLowerCase()]: false } })).text, H1_REGISTRY_UNREAD, 'twin unread');
  assert.equal(h('H1', base({ registrants: null, registered: { [DEST.toLowerCase()]: false, [alias.toLowerCase()]: null } })).text, H1_REGISTRY_UNREAD);
});

test('#116 #26: a reverted ETH sweep after the token left is not "sent"', async () => {
  const steps = {
    sendToken: async () => '0xaa' as Hex,
    waitFor: async (hash: Hex) => ({ status: hash === ('0xaa' as Hex) ? ('success' as const) : ('reverted' as const) }),
    tokenBalance: async () => 0n,
    otherTokens: async () => false,
    quoteRest: async () => ({ value: 10n ** 18n, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }) as never,
    sendRest: async () => '0xbb' as Hex,
    onStep: () => {},
  };
  await assert.rejects(
    () => withdrawTokenThenRest(steps, 5n),
    (e: unknown) => e instanceof TokenWithdrawStop && e.moved === true && e.message === TOKEN_PROBLEM.restReverted,
  );
});
