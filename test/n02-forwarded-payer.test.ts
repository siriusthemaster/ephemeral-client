// Bug bounty N02 (client 0.2.12-beta), reported by niniitowok / hayokakoweda75 on 3 Nov 2026, severity Medium (low end).
// When a funder routes ETH through a contract that someone else triggers, the payers H2 compares against were the
// contract and the sender of the carrying transaction (the third party): the real funder was in neither, no gap was
// set, and H2 said "not the payer" for a withdrawal back to the funder. Since 0.2.12 ETH that a contract forwarded
// counts as paid by the transaction's sender only when that transaction brought at least that much ETH itself; else
// the real funder cannot be read from the chain, the funding is marked `viaContract` and H2 warns instead of "not the
// payer". It does not lock Withdraw: a Safe, a smart account or a payout contract paying from its own balance looks the
// same, and locking would strand those payments. Mocked chain, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { readFunding, type FundingReader } from '../src/lib/funding';
import { withdrawChecks, type GuardInput } from '../src/lib/guards';

const S = '0x1111111111111111111111111111111111111111' as Hex;
const FUNDER = '0x2222222222222222222222222222222222222222' as Hex; // whose money it really was
const ROUTER = '0x3333333333333333333333333333333333333333' as Hex; // the contract that forwarded it
const TRIGGER = '0x4444444444444444444444444444444444444444' as Hex; // a third party that called the contract
const KEY = '0x5555555555555555555555555555555555555555' as Hex;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const AMOUNT = 1_000n;
const FWD = h(1);
const ANN = h(2);

/** One internal ETH transfer router -> S, carried by a transaction TRIGGER signed with `callValue` ETH. */
function chain(callValue: bigint): FundingReader {
  const txs: Record<string, { from: Hex; to: Hex | null; value: bigint }> = {
    [FWD]: { from: TRIGGER, to: ROUTER, value: callValue },
    [ANN]: { from: TRIGGER, to: null, value: 0n },
  };
  return {
    head: async () => 1_000n,
    balance: async () => AMOUNT,
    nonce: async () => 0,
    getLogs: async () => [],
    tx: async (hash) => (txs[hash] ? { ...txs[hash], blockNumber: 100n, nonce: 0 } : null),
    succeeded: async (hash) => (txs[hash] ? true : null),
    blockTxs: async () => [],
    tokenBalance: async () => 0n,
    explorer: async () => [{ tx: FWD, from: ROUTER, value: AMOUNT, internal: true }],
  };
}
const fund = async (callValue: bigint) =>
  (await readFunding(chain(callValue), [{ address: S, announcements: [{ txHash: ANN, caller: ROUTER, blockNumber: 100n }] }], { startBlock: 0n }))[S.toLowerCase()];

type F = { payers: Hex[]; payersKnown: boolean; viaContract: boolean };
const guard = (f: F): GuardInput => ({
  destination: FUNDER,
  stealthAddress: S,
  walletAddress: KEY,
  payers: f.payers,
  payerKnown: f.payersKnown,
  payerViaContract: f.viaContract,
  ownStealthAddresses: [S],
  usedDestinations: [],
  historyComplete: true,
  receivedAt: 0,
  isToken: false,
  hasGas: true,
  now: 10 * 3600_000,
});
const h2 = (f: F) => withdrawChecks(guard(f)).find((c) => c.id === 'H2')!;

test('N02 (0.2.19, bug bounty #59): a contract forwards ETH on a call that brought none: H2 blocks, Withdraw is locked', async () => {
  const f = await fund(0n);
  assert.deepEqual([...f.payers].sort(), [ROUTER, TRIGGER].sort(), 'the funder is in neither field');
  assert.equal(f.payersKnown, true);
  assert.equal(f.gap, null);
  assert.equal(f.viaContract, true);
  const c = h2(f);
  assert.equal(c.level, 'block');
  assert.match(c.text, /through a contract/);
  assert.notEqual(c.text, 'H2: not the payer.');
  assert.equal(withdrawChecks({ ...guard(f), destination: ROUTER }).find((x) => x.id === 'H2')!.level, 'block', 'the contract itself stays blocked');
  assert.equal(withdrawChecks({ ...guard(f), destination: TRIGGER }).find((x) => x.id === 'H2')!.level, 'block', 'the caller stays blocked');
});

test('N02 (0.2.19): a call that brought less ETH than the contract forwarded blocks too', async () => {
  const f = await fund(AMOUNT - 1n);
  assert.equal(f.viaContract, true);
  assert.equal(h2(f).level, 'block');
});

test('N02 control: the caller sent the ETH with the call (a router the payer used): the caller is the payer, nothing locks', async () => {
  for (const v of [AMOUNT, AMOUNT + 5n]) {
    const f = await fund(v);
    assert.equal(f.payersKnown, true, String(f.gap));
    assert.equal(f.gap, null);
    assert.equal(f.viaContract, false);
    assert.ok(f.payers.includes(TRIGGER) && f.payers.includes(ROUTER));
    assert.equal(h2(f).level, 'ok', 'a destination that is none of the payers passes');
    assert.equal(withdrawChecks({ ...guard(f), destination: TRIGGER }).find((c) => c.id === 'H2')!.level, 'block', 'the caller is a payer');
  }
});
