// Private security regression test for H2 payer lock bypass via pre-funded empty-code constructors
// and same-transaction SELFDESTRUCT (EIP-6780), across ETH and ERC-20 (direct CREATE and factory CREATE2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { readFunding, traceCreatedAddresses, type FundingReader, type FundLog } from '../src/lib/funding';
import { H2_VIA_CONTRACT, withdrawChecks, type GuardInput } from '../src/lib/guards';

const S = '0x1111111111111111111111111111111111111111' as Hex; // stealth address
const H = '0x2222222222222222222222222222222222222222' as Hex; // hidden pre-funder
const C = '0x3333333333333333333333333333333333333333' as Hex; // constructor / created contract (no code at latest)
const X = '0x4444444444444444444444444444444444444444' as Hex; // tx sender / relayer
const KEY = '0x5555555555555555555555555555555555555555' as Hex; // receiver key wallet
const TOKEN = '0x6666666666666666666666666666666666666666' as Hex;
const FACTORY = '0x7777777777777777777777777777777777777777' as Hex;
const FRESH = '0x8888888888888888888888888888888888888888' as Hex;
const A = 1_000_000_000_000_000n;
const TX = ('0x' + '11'.repeat(32)) as Hex;
const ANN = ('0x' + '22'.repeat(32)) as Hex;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex;
const pad = (a: Hex) => `0x${'0'.repeat(24)}${a.slice(2)}` as Hex;

const h2Check = (
  f: { payers: Hex[]; payersKnown: boolean; viaContract: boolean },
  destination: Hex,
  isToken: boolean,
) => {
  const input: GuardInput = {
    destination,
    stealthAddress: S,
    walletAddress: KEY,
    payers: f.payers,
    payerKnown: f.payersKnown,
    payerViaContract: f.viaContract,
    ownStealthAddresses: [S],
    usedDestinations: [],
    historyComplete: true,
    isToken,
    ...(isToken ? { token: { hasCode: true, standardTransfer: true }, tokenAddress: TOKEN, hasGas: false } : { hasGas: true }),
    now: 10 * 3600_000,
  };
  return withdrawChecks(input).find((c) => c.id === 'H2')!;
};

function ethReader(txTo: Hex | null): FundingReader {
  return {
    head: async () => 1_000n,
    balance: async () => A,
    nonce: async () => 0,
    getLogs: async () => [],
    tx: async (hash) =>
      hash === TX
        ? { from: X, to: txTo, value: A, blockNumber: 100n, nonce: 0 }
        : hash === ANN
          ? { from: X, to: null, value: 0n, blockNumber: 100n, nonce: 1 }
          : null,
    succeeded: async (hash) => (hash === TX || hash === ANN ? true : null),
    blockTxs: async () => [],
    tokenBalance: async () => 0n,
    explorer: async () => [{ tx: TX, from: C, value: A, internal: true }],
    code: async () => '0x',
  };
}

function tokenReader(txTo: Hex | null, extra?: Partial<FundingReader>): FundingReader {
  const log: FundLog = {
    address: TOKEN,
    topics: [TRANSFER, pad(C), pad(S)],
    data: `0x${A.toString(16).padStart(64, '0')}`,
    transactionHash: TX,
    logIndex: 0,
    blockNumber: 100n,
  };
  return {
    head: async () => 1_000n,
    balance: async () => 0n,
    nonce: async () => 0,
    getLogs: async ({ topics }) => (topics[0] === TRANSFER ? [log] : []),
    tx: async (hash) =>
      hash === TX
        ? { from: X, to: txTo, value: 0n, blockNumber: 100n, nonce: 0 }
        : hash === ANN
          ? { from: X, to: null, value: 0n, blockNumber: 100n, nonce: 1 }
          : null,
    succeeded: async (hash) => (hash === TX || hash === ANN ? true : null),
    blockTxs: async () => [],
    tokenBalance: async (token, holder) => (token === TOKEN && holder === S ? A : 0n),
    explorer: async () => [],
    code: async () => '0x',
    ...extra,
  };
}

const fund = (r: FundingReader) =>
  readFunding(r, [{ address: S, announcements: [{ txHash: ANN, caller: X, blockNumber: 100n }] }], { startBlock: 0n }).then(
    (m) => m[S],
  );

test('ETH: pre-funded direct CREATE (empty-code constructor or same-tx SELFDESTRUCT) locks H2', async () => {
  const f = await fund(ethReader(null));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, true);
  const h2 = h2Check(f, H, false);
  assert.equal(h2.level, 'block');
  assert.equal(h2.text, H2_VIA_CONTRACT);
});

test('ETH: pre-funded factory CREATE2 (empty-code constructor or same-tx SELFDESTRUCT) locks H2', async () => {
  const f = await fund(ethReader(FACTORY));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, true);
  const h2 = h2Check(f, H, false);
  assert.equal(h2.level, 'block');
  assert.equal(h2.text, H2_VIA_CONTRACT);
});

test('ERC-20: pre-funded direct CREATE (RETURN(0,0) or same-tx SELFDESTRUCT) locks H2', async () => {
  const f = await fund(tokenReader(null));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, true);
  const h2 = h2Check(f, H, true);
  assert.equal(h2.level, 'block');
  assert.equal(h2.text, H2_VIA_CONTRACT);
});

test('ERC-20: factory CREATE2 without call trace fails closed and locks H2', async () => {
  const f = await fund(tokenReader(FACTORY));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, true);
  const h2 = h2Check(f, H, true);
  assert.equal(h2.level, 'block');
  assert.equal(h2.text, H2_VIA_CONTRACT);
});

test('ERC-20: factory CREATE2 with call trace listing created address locks H2', async () => {
  const f = await fund(tokenReader(FACTORY, { traceCreated: async () => [C] }));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, true);
  const h2 = h2Check(f, H, true);
  assert.equal(h2.level, 'block');
  assert.equal(h2.text, H2_VIA_CONTRACT);
});

test('ERC-20 control: relayed EOA transfer directly on token contract (EIP-3009 / transferFrom) does not lock H2', async () => {
  const f = await fund(tokenReader(TOKEN));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, false);
  assert.equal(h2Check(f, FRESH, true).level, 'ok');
  assert.equal(h2Check(f, C, true).level, 'block');
  assert.equal(h2Check(f, X, true).level, 'block');
});

test('ERC-20 control: relayed EOA transfer via router with trace proving no creation of sender does not lock H2', async () => {
  const f = await fund(tokenReader(FACTORY, { traceCreated: async () => [] }));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, false);
  assert.equal(h2Check(f, FRESH, true).level, 'ok');
  assert.equal(h2Check(f, C, true).level, 'block');
});

test('traceCreatedAddresses: collects CREATE/CREATE2 at any depth, skips reverted, fails closed on malformed', () => {
  assert.deepEqual(
    traceCreatedAddresses({
      type: 'CALL',
      from: X,
      to: FACTORY,
      calls: [
        { type: 'CREATE2', from: FACTORY, to: '0x' + C.slice(2).toUpperCase() },
        { type: 'CREATE', from: FACTORY, to: FRESH, error: 'execution reverted' },
        { type: 'CALL', from: FACTORY, to: TOKEN, calls: [{ type: 'create', from: TOKEN, to: H }] },
      ],
    }),
    [C, H],
  );
  assert.equal(traceCreatedAddresses({ type: 'CREATE', from: X, to: 'not-an-address' }), null);
  assert.equal(traceCreatedAddresses(null), null);
});
