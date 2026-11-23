// Bug bounty (Low): the timing advice counted from the block time of the announcement. A payer can announce long
// before (or after) paying, so a payment that arrived minutes ago looked old enough. Since 0.2.10 the time is that of
// the block the funds arrived in, read from the chain (funding.ts arrivalBlock: the latest block of an ETH transfer
// or a token log to the address), and the timing check runs on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { arrivalBlock, readFunding, type Funding, type FundingReader, type FundLog } from '../src/lib/funding';
import { withdrawChecks, type GuardInput } from '../src/lib/guards';

const S = '0x1111111111111111111111111111111111111111' as Hex;
const PAYER = '0x2222222222222222222222222222222222222222' as Hex;
const TOKEN = '0x3333333333333333333333333333333333333333' as Hex;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const HOUR = 3_600_000;

/** Block n is mined at 12 s per block after a fixed start; the explorer lists `eth` as payments to S. */
const START = 1_790_000_000_000;
const timeOf = (n: bigint) => START + Number(n) * 12_000;
function reader(eth: { tx: Hex; block: bigint; value: bigint }[], logs: FundLog[]): FundingReader {
  return {
    head: async () => 10_000n,
    balance: async () => eth.reduce((s, e) => s + e.value, 0n),
    nonce: async () => 0,
    getLogs: async ({ topics }) => (topics[0] === TRANSFER ? logs : []),
    tx: async (hash) => {
      const e = eth.find((x) => x.tx === hash);
      if (e) return { from: PAYER, to: S, value: e.value, blockNumber: e.block };
      if (logs.some((l) => l.transactionHash === hash)) return { from: PAYER, to: TOKEN, value: 0n, blockNumber: 100n };
      return { from: PAYER, to: null, value: 0n, blockNumber: 100n };
    },
    succeeded: async () => true,
    blockTxs: async () => [],
    tokenBalance: async () => 5n,
    explorer: async () => eth.map((e) => ({ tx: e.tx, from: PAYER, value: e.value, internal: false })),
  };
}
const guard = (receivedAt: number | undefined, now: number): GuardInput => ({
  destination: '0x6666666666666666666666666666666666666666',
  stealthAddress: S,
  walletAddress: '0x7777777777777777777777777777777777777777',
  payer: PAYER,
  payerKnown: true,
  ownStealthAddresses: [S],
  usedDestinations: [],
  historyComplete: true,
  receivedAt,
  isToken: false,
  hasGas: true,
  now,
});
const timing = (receivedAt: number | undefined, now: number) => withdrawChecks(guard(receivedAt, now)).find((c) => c.id === 'time');

test('the report: announced at block 100, paid at block 9,000; 20 minutes after the payment the timing advice shows', async () => {
  const f = (await readFunding(reader([{ tx: h(1), block: 9_000n, value: 1000n }], []), [{ address: S, announcements: [{ txHash: h(9), caller: PAYER, blockNumber: 100n }] }], { startBlock: 0n }))[S.toLowerCase()];
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(arrivalBlock(f), 9_000n);
  const now = timeOf(9_000n) + 20 * 60_000;
  // from the announcement (about 30 hours earlier) nothing would show
  assert.equal(timing(timeOf(100n), now), undefined, 'the old input: announcement time');
  const t = timing(timeOf(arrivalBlock(f)!), now);
  assert.equal(t?.level, 'warn');
  assert.match(t!.text, /received less than an hour ago/);
  // and 2 hours after the payment it is gone
  assert.equal(timing(timeOf(9_000n), timeOf(9_000n) + 2 * HOUR), undefined);
});

test('the latest arrival counts: a second ETH transfer or a token log later than the first payment', () => {
  const eth = (block: bigint | null, value = 1n) => ({ tx: h(1), from: PAYER, txFrom: PAYER, value, blockNumber: block, direct: true });
  const tok = (block: bigint | null) => ({ token: TOKEN, from: PAYER, txFrom: PAYER, tx: h(2), logIndex: 0, blockNumber: block, value: 5n, kind: 'erc20' as const, standard: true });
  const f = (e: ReturnType<typeof eth>[], t: ReturnType<typeof tok>[]) => ({ eth: e, tokens: t }) as unknown as Funding;
  assert.equal(arrivalBlock(f([eth(500n), eth(700n)], [])), 700n);
  assert.equal(arrivalBlock(f([eth(500n)], [tok(800n)])), 800n);
  assert.equal(arrivalBlock(f([eth(900n, 0n)], [tok(800n)])), 800n, 'a zero ETH entry is no arrival');
  assert.equal(arrivalBlock(f([eth(null)], [])), null, 'no known block');
  assert.equal(arrivalBlock(undefined), null);
});

test('a token payment: the block of its Transfer log', async () => {
  const log: FundLog = { address: TOKEN, topics: [TRANSFER, pad(PAYER), pad(S)], data: `0x${(5n).toString(16).padStart(64, '0')}`, blockNumber: 4_242n, transactionHash: h(3), logIndex: 1 };
  const f = (await readFunding(reader([], [log]), [{ address: S, announcements: [{ txHash: h(9), caller: PAYER, blockNumber: 4_240n }] }], { startBlock: 0n }))[S.toLowerCase()];
  assert.equal(arrivalBlock(f), 4_242n);
});
