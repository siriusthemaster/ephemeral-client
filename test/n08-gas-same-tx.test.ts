// Bug bounty N08 (client 0.2.12-beta), reported by Swaplane (EPH-12) on 3 Nov 2026, severity Medium.
// H5 said "pays its own gas" when the key wallet sent the gas ETH in the same transaction as the token: gasSenders
// skipped every ETH arrival whose transaction also carried a token, so a key wallet leg in that transaction never
// reached the linked wallet check. Since 0.2.12 only a sender that already paid that token (its sender, operator or
// the transaction's sender) is skipped; any other sender of ETH in that transaction is a gas sender. Mocked chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { gasSenders, readFunding, type FundingReader, type FundLog } from '../src/lib/funding';
import { withdrawChecks, type GuardInput } from '../src/lib/guards';

const S = '0x1111111111111111111111111111111111111111' as Hex;
const KEY = '0x3333333333333333333333333333333333333333' as Hex;
const PAYER = '0x4444444444444444444444444444444444444444' as Hex;
const RELAYER = '0x6666666666666666666666666666666666666666' as Hex;
const TOKEN = '0x9999999999999999999999999999999999999999' as Hex;
const SB = '0xabababababababababababababababababababab' as Hex;
const FRESH = '0x7777777777777777777777777777777777777777' as Hex;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const BUY = h(1);
const ANN = h(2);

async function fundWith(tokenFrom: Hex, txFrom: Hex, ethFrom: Hex) {
  const log: FundLog = { address: TOKEN, topics: [TRANSFER, pad(tokenFrom), pad(S)], data: `0x${(5n).toString(16).padStart(64, '0')}`, blockNumber: 100n, transactionHash: BUY, logIndex: 1 };
  const txs: Record<string, { from: Hex; to: Hex | null; value: bigint }> = {
    [BUY]: { from: txFrom, to: SB, value: 1_000n },
    [ANN]: { from: txFrom, to: null, value: 0n },
  };
  const r: FundingReader = {
    head: async () => 1_000n,
    balance: async () => 3n,
    nonce: async () => 0,
    getLogs: async ({ topics }) => (topics[0] === TRANSFER ? [log] : []),
    tx: async (hash) => (txs[hash] ? { ...txs[hash], blockNumber: 100n, nonce: 0 } : null),
    succeeded: async (hash) => (txs[hash] ? true : null),
    blockTxs: async () => [],
    tokenBalance: async () => 5n,
    explorer: async () => [{ tx: BUY, from: ethFrom, value: 3n, internal: true }],
  };
  const f = (await readFunding(r, [{ address: S, announcements: [{ txHash: ANN, caller: SB, blockNumber: 100n }] }], { startBlock: 0n }))[S.toLowerCase()];
  return f;
}

const base: GuardInput = {
  destination: FRESH,
  stealthAddress: S,
  walletAddress: KEY,
  payers: [PAYER],
  payerKnown: true,
  ownStealthAddresses: [S],
  usedDestinations: [],
  historyComplete: true,
  receivedAt: 0,
  isToken: true,
  token: { hasCode: true, standardTransfer: true },
  tokenAddress: TOKEN,
  hasGas: true,
  now: 10 * 3600_000,
};

test('N08: the key wallet sent ETH in the same transaction as the token (a relayer called it): it is a gas sender and H5 blocks', async () => {
  const f = await fundWith(PAYER, RELAYER, KEY);
  assert.equal(f.payersKnown, true, String(f.gap));
  const senders = gasSenders(f)!;
  assert.ok(senders.includes(KEY), 'the key wallet leg is not skipped');
  const c = withdrawChecks({ ...base, gasFrom: senders }).find((x) => x.id === 'H5')!;
  assert.equal(c.level, 'block');
  assert.match(c.text, /came from a linked wallet \(your key wallet\)/);
});

test('N08 control: a gas tip from the contract that sent the token, in the transaction its caller signed, is still part of the payment', async () => {
  const f = await fundWith(SB, PAYER, SB);
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.deepEqual(gasSenders(f), []);
  assert.equal(withdrawChecks({ ...base, historyComplete: true, gasFrom: gasSenders(f)! }).find((x) => x.id === 'H5')!.level, 'ok');
});
