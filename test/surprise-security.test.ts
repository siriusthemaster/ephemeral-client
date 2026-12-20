import test from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Hex, PublicClient } from 'viem';
import { tokenInfo } from '../src/lib/io.js';
import { withdrawChecks, blocking, quoteFeeDrift, isKnownPoisoningCode } from '../src/lib/guards.js';

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const TOKEN = '0x1111111111111111111111111111111111111111' as Address;
const HOLDER = '0x2222222222222222222222222222222222222222' as Address;
const PAYER = '0x3333333333333333333333333333333333333333' as Address;
const KEY_WALLET = '0x4444444444444444444444444444444444444444' as Address;
const DEST = '0x5555555555555555555555555555555555555555' as Address;

test('Surprise R03: tokenInfo clamps/guards huge decimals() without hanging formatUnits', async () => {
  const mockClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'symbol') return 'EVIL';
      if (functionName === 'decimals') return 20_000_000;
      if (functionName === 'balanceOf') return 1_000_000n;
      throw new Error('unexpected');
    },
  } as unknown as PublicClient;

  const t0 = performance.now();
  const info = await tokenInfo(mockClient, TOKEN, HOLDER);
  const ms = performance.now() - t0;

  assert.ok(ms < 500, `tokenInfo took too long: ${ms}ms`);
  assert.ok(info.formatted.length < 100, `formatted string too long: ${info.formatted.length}`);
  assert.match(info.formatted, /raw units/i);
});

test('Surprise R05: withdrawChecks blocks destination delegated under EIP-7702 to a known poisoning contract', () => {
  const poisonCode = '0xef01007bafbc8c81159fddf5e1b825d7ba88de0007e40a';
  assert.equal(isKnownPoisoningCode(poisonCode), true);
  assert.equal(isKnownPoisoningCode('0x'), false);

  const checks = withdrawChecks({
    destination: DEST as Hex,
    stealthAddress: HOLDER as Hex,
    walletAddress: KEY_WALLET as Hex,
    payers: [PAYER as Hex],
    payerKnown: true,
    ownStealthAddresses: [HOLDER as Hex],
    usedDestinations: [],
    historyComplete: true,
    isToken: false,
    hasGas: true,
    destCode: poisonCode,
    now: Date.now(),
  });

  assert.equal(blocking(checks), true);
  assert.ok(checks.some((c) => c.level === 'block' && /poison|7702|delegat/i.test(c.text)));
});

test('Surprise R09: quoteFeeDrift blocks silent large fee jump between displayed and click-time quote', () => {
  // Displayed fee 0.00042 ETH, fresh fee 0.09 ETH on 0.1 ETH payment
  const shownFee = 420_000_000_000_000n;
  const freshFee = 90_000_000_000_000_000n;
  const shownVal = 100_000_000_000_000_000n - shownFee;
  const freshVal = 100_000_000_000_000_000n - freshFee;

  const drift = quoteFeeDrift(shownFee, freshFee, shownVal, freshVal);
  assert.ok(drift !== null, 'expected quoteFeeDrift to block 200x fee jump');

  // Small normal fee movement (+10%, <0.001 ETH) is allowed
  const smallFresh = shownFee + shownFee / 10n;
  assert.equal(quoteFeeDrift(shownFee, smallFresh, shownVal, 100_000_000_000_000_000n - smallFresh), null);
});
