// Bug bounty (H5, Medium): for a token payment the gas check passed as soon as the payment address held any ETH
// ("H5: pays its own gas."), even when that ETH had been sent by the key wallet or by another address linked to the
// user, which ties the payment to them the moment it is withdrawn. Since 0.2.10 the senders of that ETH are read from
// the chain (funding.ts gasSenders) and compared with every linked wallet: the key wallet, a registrant, another
// payment address of the user and a destination their payments went to block; the payer of another payment of theirs
// warns; a source not read warns. ETH that came in the same transaction as the token (a gas tip such as StealthBuy's)
// is part of the payment. Mocked chain, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { gasSenders, readFunding, type FundingReader, type FundLog } from '../src/lib/funding';
import { H5_OWN_GAS, blocking, withdrawChecks, type GuardInput } from '../src/lib/guards';

const S = '0x1111111111111111111111111111111111111111' as Hex; // the token payment being withdrawn
const OTHER = '0x2222222222222222222222222222222222222222' as Hex; // another payment address of the same user
const KEY = '0x3333333333333333333333333333333333333333' as Hex; // the key wallet
const PAYER = '0x4444444444444444444444444444444444444444' as Hex; // paid the token
const USED = '0x5555555555555555555555555555555555555555' as Hex; // where another payment was withdrawn
const FRESH = '0x6666666666666666666666666666666666666666' as Hex;
const OTHER_PAYER = '0x7777777777777777777777777777777777777777' as Hex; // paid the other payment
const REGISTRANT = '0x8888888888888888888888888888888888888888' as Hex;
const TOKEN = '0x9999999999999999999999999999999999999999' as Hex;
const SB = '0xabababababababababababababababababababab' as Hex; // a StealthBuy-like contract
const STANDARD = { hasCode: true, standardTransfer: true };

const base: GuardInput = {
  destination: FRESH,
  stealthAddress: S,
  walletAddress: KEY,
  registrants: [REGISTRANT],
  payer: PAYER,
  payers: [PAYER],
  payerKnown: true,
  ownStealthAddresses: [S, OTHER],
  usedDestinations: [USED],
  historyComplete: true,
  receivedAt: 0,
  isToken: true,
  token: STANDARD,
  tokenAddress: TOKEN,
  hasGas: true,
  gasFrom: [PAYER],
  otherPayers: [OTHER_PAYER],
  now: 10 * 3600_000,
};
const h5 = (g: Partial<GuardInput>) => withdrawChecks({ ...base, ...g }).find((c) => c.id === 'H5')!;

test('control: a token payment whose gas came from its payer passes with "H5: pays its own gas."', () => {
  const c = h5({});
  assert.equal(c.level, 'ok');
  assert.equal(c.text, H5_OWN_GAS);
  assert.equal(blocking(withdrawChecks(base)), false);
  // gas that came only with the payment itself (no separate ETH sender)
  assert.equal(h5({ gasFrom: [] }).level, 'ok');
});

test('the report: gas sent by the key wallet blocks a token withdrawal, with a text that it came from a linked wallet', () => {
  for (const k of [KEY, KEY.toUpperCase().replace('0X', '0x') as Hex]) {
    const c = h5({ gasFrom: [PAYER, k] });
    assert.equal(c.level, 'block');
    assert.match(c.text, /^H5: the ETH for gas on this payment came from a linked wallet \(your key wallet\)/);
    assert.equal(blocking(withdrawChecks({ ...base, gasFrom: [k] })), true);
  }
});

test('gas from another address linked to the user blocks: registrant, another payment address, a past destination', () => {
  assert.match(h5({ gasFrom: [REGISTRANT] }).text, /linked wallet \(a wallet that published your meta-address\)/);
  assert.match(h5({ gasFrom: [OTHER] }).text, /linked wallet \(another of your payment addresses\)/);
  assert.match(h5({ gasFrom: [USED] }).text, /linked wallet \(an address your payments were withdrawn to\)/);
  for (const g of [REGISTRANT, OTHER, USED]) assert.equal(h5({ gasFrom: [g] }).level, 'block', g);
  // the payment address itself is not "another" payment address
  assert.equal(h5({ gasFrom: [S] }).level, 'ok');
});

test('gas from the payer of another payment of yours warns (the two payments get tied); not when it also paid this one', () => {
  const c = h5({ gasFrom: [OTHER_PAYER] });
  assert.equal(c.level, 'warn');
  assert.match(c.text, /came from a linked wallet \(the payer of another payment of yours\)/);
  // the same address paid this payment too: the gas adds no new link
  assert.equal(h5({ gasFrom: [OTHER_PAYER], payers: [PAYER, OTHER_PAYER] }).level, 'ok');
});

test('fail safe: gas source not read warns, never "pays its own gas"', () => {
  for (const gasFrom of [undefined, null]) {
    const c = h5({ gasFrom });
    assert.equal(c.level, 'warn');
    assert.match(c.text, /could not be read from the chain/);
  }
});

test('a payment whose asset is unknown is treated like a token payment: gas from the key wallet blocks', () => {
  const c = h5({ isToken: false, token: undefined, assetUnknown: true, gasFrom: [KEY] });
  assert.equal(c.level, 'block');
  // without a linked sender it keeps the 0.2.9 warning
  assert.equal(h5({ isToken: false, token: undefined, assetUnknown: true, gasFrom: [PAYER] }).level, 'warn');
  // no gas at all: still the 0.2.9 block
  assert.equal(h5({ isToken: false, token: undefined, assetUnknown: true, hasGas: false }).level, 'block');
});

test('an ETH payment is not judged by H5 gas sources (its own ETH pays the gas)', () => {
  assert.equal(h5({ isToken: false, token: undefined, tokenAddress: undefined, gasFrom: [KEY] }).text, H5_OWN_GAS);
});

// ------------------------------------------------------------------ gas senders read from the chain

const pad = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const word = (n: bigint) => n.toString(16).padStart(64, '0');
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
type Tx = { from: Hex; to: Hex | null; value: bigint; block: bigint };
/** A chain with one token payment to S and some ETH on S, every source readable (Blockscout on). */
function chain(txs: Record<string, Tx>, eth: { tx: Hex; from: Hex; value: bigint; internal: boolean }[], logs: FundLog[]): FundingReader {
  const balance = eth.reduce((s, e) => s + e.value, 0n);
  return {
    head: async () => 1_000n,
    balance: async () => balance,
    nonce: async () => 0,
    getLogs: async ({ topics }) => (topics[0] === TRANSFER ? logs : []),
    tx: async (hash) => (txs[hash] ? { from: txs[hash].from, to: txs[hash].to, value: txs[hash].value, blockNumber: txs[hash].block } : null),
    succeeded: async (hash) => (txs[hash] ? true : null),
    blockTxs: async () => [],
    tokenBalance: async () => 5n,
    explorer: async () => eth.map((e) => ({ ...e })),
  };
}
const tokenLog = (tx: Hex, block: bigint): FundLog => ({
  address: TOKEN,
  topics: [TRANSFER, pad(SB), pad(S)],
  data: `0x${word(5n)}`,
  blockNumber: block,
  transactionHash: tx,
  logIndex: 1,
});

test('gasSenders: a gas tip in the token payment transaction is part of the payment; a separate top-up is not', async () => {
  // Buy privately for yourself: your key wallet calls a StealthBuy-like contract, which sends the tokens and a gas tip
  // to S in the same transaction (an internal ETH transfer from the contract)
  const BUY = h(1);
  const TOPUP = h(2);
  const txs: Record<string, Tx> = {
    [BUY]: { from: KEY, to: SB, value: 1_000n, block: 100n },
    [h(9)]: { from: KEY, to: SB, value: 0n, block: 100n }, // the announcement (caller SB)
    [TOPUP]: { from: KEY, to: S, value: 7n, block: 200n },
  };
  const q = { address: S, announcements: [{ txHash: h(9), caller: SB, blockNumber: 100n }] };
  const tip = { tx: BUY, from: SB, value: 3n, internal: true };
  const only = await readFunding(chain(txs, [tip], [tokenLog(BUY, 100n)]), [q], { startBlock: 0n });
  const f1 = only[S.toLowerCase()];
  assert.equal(f1.payersKnown, true, String(f1.gap));
  assert.deepEqual(gasSenders(f1), [], 'the tip came with the tokens');
  const c1 = withdrawChecks({ ...base, payers: f1.payers, gasFrom: gasSenders(f1), otherPayers: [] });
  assert.equal(c1.find((c) => c.id === 'H5')!.text, H5_OWN_GAS);

  // the key wallet later tops S up with ETH for gas in its own transaction: blocked
  const topped = await readFunding(chain(txs, [tip, { tx: TOPUP, from: KEY, value: 7n, internal: false }], [tokenLog(BUY, 100n)]), [q], { startBlock: 0n });
  const f2 = topped[S.toLowerCase()];
  assert.equal(f2.payersKnown, true, String(f2.gap));
  assert.deepEqual(gasSenders(f2), [KEY.toLowerCase()]);
  const c2 = withdrawChecks({ ...base, payers: f2.payers, gasFrom: gasSenders(f2), otherPayers: [] });
  assert.equal(c2.find((c) => c.id === 'H5')!.level, 'block');
  assert.equal(blocking(c2), true);
});

test('gasSenders is null while the funding is not fully read (H5 then warns, H2 blocks)', async () => {
  assert.equal(gasSenders(undefined), null);
  const r = await readFunding(
    { ...chain({}, [], []), head: async () => Promise.reject(new Error('down')) },
    [{ address: S, announcements: [{ txHash: h(9), caller: SB, blockNumber: 100n }] }],
    { startBlock: 0n },
  );
  assert.equal(r[S.toLowerCase()].payersKnown, false);
  assert.equal(gasSenders(r[S.toLowerCase()]), null);
});
