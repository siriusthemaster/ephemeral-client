import test from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Hex, PublicClient } from 'viem';
import { tokenInfo } from '../src/lib/io.js';
import { readFunding, viaContractForAsset, type FundingReader, type FundLog } from '../src/lib/funding.js';
import {
  withdrawChecks,
  blocking,
  canOverrideBlocks,
  effectiveBlocking,
  isOverridableBlock,
  recheck,
  quoteFeeDrift,
  isKnownPoisoningCode,
  H2_VIA_CONTRACT,
} from '../src/lib/guards.js';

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

const pad32 = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const TRANSFER_SIG = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const word64 = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;
const txHash = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

test('Surprise R01: ETH contract dust does NOT block ERC-20 withdrawal, and token contract dust does NOT block ETH or other token withdrawal', async () => {
  const ATTACKER_EOA = '0x6666666666666666666666666666666666666666' as Hex;
  const ATTACKER_CONTRACT = '0x7777777777777777777777777777777777777777' as Hex;
  const DUST_TOKEN = '0x8888888888888888888888888888888888888888' as Hex;
  const TX_PAY = txHash(10);
  const TX_ANN = txHash(11);
  const TX_DUST_ETH = txHash(12);
  const TX_DUST_TOK = txHash(13);

  // Case A: Real EOA ERC-20 payment + 1 wei internal ETH dust from attacker contract
  const tokenLog: FundLog = {
    address: TOKEN as Hex,
    topics: [TRANSFER_SIG, pad32(PAYER), pad32(HOLDER)],
    data: word64(1_000_000n),
    blockNumber: 100n,
    transactionHash: TX_PAY,
    logIndex: 0,
  };
  const readerA: FundingReader = {
    head: async () => 200n,
    balance: async () => 1_000_000_000_000_001n,
    nonce: async () => 0,
    getLogs: async ({ topics }) => (topics[0] === TRANSFER_SIG ? [tokenLog] : []),
    tx: async (h) => {
      if (h === TX_PAY) return { from: PAYER, to: HOLDER, value: 1_000_000_000_000_000n, blockNumber: 100n };
      if (h === TX_ANN) return { from: PAYER, to: PAYER, value: 0n, blockNumber: 100n };
      if (h === TX_DUST_ETH) return { from: ATTACKER_EOA, to: ATTACKER_CONTRACT, value: 1n, blockNumber: 110n };
      return null;
    },
    succeeded: async () => true,
    blockTxs: async () => [],
    tokenBalance: async (tok) => (tok.toLowerCase() === TOKEN.toLowerCase() ? 1_000_000n : 0n),
    explorer: async () => [
      { tx: TX_PAY, from: PAYER, value: 1_000_000_000_000_000n, internal: false },
      { tx: TX_DUST_ETH, from: ATTACKER_CONTRACT, value: 1n, internal: true },
    ],
    code: async (addr) => (addr.toLowerCase() === ATTACKER_CONTRACT.toLowerCase() ? '0x6001' : '0x'),
  };
  const resA = await readFunding(
    readerA,
    [{ address: HOLDER as Hex, announcements: [{ txHash: TX_ANN, caller: PAYER as Hex, blockNumber: 100n }] }],
    { startBlock: 0n },
  );
  const fA = resA[HOLDER.toLowerCase()];
  assert.equal(fA.payersKnown, true);
  assert.equal(fA.viaContract, true, 'global viaContract stays true for backwards compatibility');
  assert.equal(fA.ethViaContract, true, 'ETH arrived via contract');
  assert.deepEqual(fA.tokensViaContract, [], 'real ERC-20 token did not arrive via contract');
  assert.equal(viaContractForAsset(fA, TOKEN), false, 'ETH contract dust must NOT lock TOKEN withdrawal');
  assert.equal(viaContractForAsset(fA, null), true, 'ETH withdrawal itself still sees ethViaContract');

  const tokenChecks = withdrawChecks({
    destination: DEST as Hex,
    stealthAddress: HOLDER as Hex,
    walletAddress: KEY_WALLET as Hex,
    payers: fA.payers,
    payerKnown: true,
    payerViaContract: viaContractForAsset(fA, TOKEN),
    ownStealthAddresses: [HOLDER as Hex],
    usedDestinations: [],
    historyComplete: true,
    isToken: true,
    token: { hasCode: true, standardTransfer: true },
    tokenAddress: TOKEN as Hex,
    hasGas: true,
    gasFrom: [PAYER as Hex],
    now: Date.now(),
  });
  assert.equal(blocking(tokenChecks), false, 'ERC-20 withdrawal must not be blocked by unrelated ETH contract dust');

  // Case B: Real EOA ETH payment + 1 wei dust ERC-20 from attacker contract
  const dustLog: FundLog = {
    address: DUST_TOKEN,
    topics: [TRANSFER_SIG, pad32(ATTACKER_CONTRACT), pad32(HOLDER)],
    data: word64(1n),
    blockNumber: 120n,
    transactionHash: TX_DUST_TOK,
    logIndex: 0,
  };
  const readerB: FundingReader = {
    head: async () => 200n,
    balance: async () => 500_000_000_000_000_000n,
    nonce: async () => 0,
    getLogs: async ({ topics }) => (topics[0] === TRANSFER_SIG ? [dustLog] : []),
    tx: async (h) => {
      if (h === TX_PAY) return { from: PAYER, to: HOLDER, value: 500_000_000_000_000_000n, blockNumber: 100n };
      if (h === TX_ANN) return { from: PAYER, to: PAYER, value: 0n, blockNumber: 100n };
      if (h === TX_DUST_TOK) return { from: ATTACKER_EOA, to: ATTACKER_CONTRACT, value: 0n, blockNumber: 120n };
      return null;
    },
    succeeded: async () => true,
    blockTxs: async () => [],
    tokenBalance: async () => 1n,
    explorer: async () => [{ tx: TX_PAY, from: PAYER, value: 500_000_000_000_000_000n, internal: false }],
    code: async (addr) => (addr.toLowerCase() === ATTACKER_CONTRACT.toLowerCase() ? '0x6001' : '0x'),
  };
  const resB = await readFunding(
    readerB,
    [{ address: HOLDER as Hex, announcements: [{ txHash: TX_ANN, caller: PAYER as Hex, blockNumber: 100n }] }],
    { startBlock: 0n },
  );
  const fB = resB[HOLDER.toLowerCase()];
  assert.equal(fB.payersKnown, true);
  assert.equal(fB.ethViaContract, false, 'ETH did not arrive via contract');
  assert.deepEqual(fB.tokensViaContract, [DUST_TOKEN.toLowerCase()]);
  assert.equal(viaContractForAsset(fB, null), false, 'token contract dust must NOT lock ETH withdrawal');
  assert.equal(viaContractForAsset(fB, TOKEN), false, 'unrelated token contract dust must NOT lock another token');
  assert.equal(viaContractForAsset(fB, DUST_TOKEN), true, 'withdrawing the contract-funded dust token itself still flags viaContract');

  const ethChecks = withdrawChecks({
    destination: DEST as Hex,
    stealthAddress: HOLDER as Hex,
    walletAddress: KEY_WALLET as Hex,
    payers: fB.payers,
    payerKnown: true,
    payerViaContract: viaContractForAsset(fB, null),
    ownStealthAddresses: [HOLDER as Hex],
    usedDestinations: [],
    historyComplete: true,
    isToken: false,
    hasGas: true,
    now: Date.now(),
  });
  assert.equal(blocking(ethChecks), false, 'ETH withdrawal must not be blocked by unrelated ERC-20 contract dust');
});

test('Surprise R01: same-asset contract funding still blocks by default (preserving kat H2 fix) and requires explicit override', () => {
  const sameAssetContractChecks = withdrawChecks({
    destination: DEST as Hex,
    stealthAddress: HOLDER as Hex,
    walletAddress: KEY_WALLET as Hex,
    payers: [PAYER as Hex],
    payerKnown: true,
    payerViaContract: true,
    ownStealthAddresses: [HOLDER as Hex],
    usedDestinations: [],
    historyComplete: true,
    isToken: false,
    hasGas: true,
    now: Date.now(),
  });

  const h2 = sameAssetContractChecks.find((c) => c.id === 'H2')!;
  assert.equal(h2.level, 'block');
  assert.equal(h2.text, H2_VIA_CONTRACT);
  assert.equal(isOverridableBlock(h2), true);
  assert.equal(canOverrideBlocks(sameAssetContractChecks), true);
  // Blocked by default when override is false
  assert.equal(blocking(sameAssetContractChecks), true);
  assert.equal(effectiveBlocking(sameAssetContractChecks, false), true);
  // Unlocked only when user explicitly opts in
  assert.equal(effectiveBlocking(sameAssetContractChecks, true), false);
  // recheck blocks by default, allows only exact shown overridable block when overriddenBlocks=true
  assert.ok(recheck(sameAssetContractChecks, sameAssetContractChecks, false) !== null);
  assert.equal(recheck(sameAssetContractChecks, sameAssetContractChecks, true), null);

  // H5 poisoned registrant + 1 wei EOA ETH dust on token payment: blocked by default, explicitly overridable
  const POISON_REG = '0x9999999999999999999999999999999999999999' as Hex;
  const h5DustChecks = withdrawChecks({
    destination: DEST as Hex,
    stealthAddress: HOLDER as Hex,
    walletAddress: KEY_WALLET as Hex,
    registrants: [POISON_REG],
    payers: [PAYER as Hex],
    payerKnown: true,
    ownStealthAddresses: [HOLDER as Hex],
    usedDestinations: [],
    historyComplete: true,
    isToken: true,
    token: { hasCode: true, standardTransfer: true },
    tokenAddress: TOKEN as Hex,
    hasGas: true,
    gasFrom: [PAYER as Hex, POISON_REG],
    now: Date.now(),
  });
  assert.equal(effectiveBlocking(h5DustChecks, false), true);
  assert.equal(canOverrideBlocks(h5DustChecks), true);
  assert.equal(effectiveBlocking(h5DustChecks, true), false);
  assert.equal(recheck(h5DustChecks, h5DustChecks, true), null);

  // Hard blocks (direct H2 payer match, H1 key wallet, EIP-7702 poisoning) are NEVER overridable
  const directPayerChecks = withdrawChecks({
    destination: PAYER as Hex,
    stealthAddress: HOLDER as Hex,
    walletAddress: KEY_WALLET as Hex,
    payers: [PAYER as Hex],
    payerKnown: true,
    payerViaContract: true,
    ownStealthAddresses: [HOLDER as Hex],
    usedDestinations: [],
    historyComplete: true,
    isToken: false,
    hasGas: true,
    now: Date.now(),
  });
  assert.equal(canOverrideBlocks(directPayerChecks), false);
  assert.equal(effectiveBlocking(directPayerChecks, true), true);
  assert.ok(recheck(sameAssetContractChecks, directPayerChecks, true) !== null, 'recheck must still stop if a hard block appears');
});
