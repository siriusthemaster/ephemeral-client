// Bug bounty (H2, Medium): the funding pass behind H2 read only ERC-20 and ERC-721 Transfer logs to a payment address.
// An ERC-1155 TransferSingle or TransferBatch has another topic, with operator, from and to in topics 1 to 3, so its
// sender never became a payer and H2 could say "not the payer" for the address that sent the token. 0.2.9 did not read
// them (MANIFEST 26.10: "ERC-1155 is not read"). Since 0.2.10 readFunding asks for both events with `to` = the
// payment address, and the operator, the sender and the sender of the transaction are payers. The H3 node check reads
// ERC-1155 logs out of an address too (an approved operator moves them without the address's nonce), as the public
// withdrawal-policy module does since 25.10. Mocked chain and explorer, no network.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { toEventSelector, type Hex } from 'viem';
import { TRANSFER_BATCH_TOPIC, TRANSFER_SINGLE_TOPIC, paymentView, readFunding, type FundingReader, type FundLog } from '../src/lib/funding';
import { TRANSFER_BATCH_TOPIC as H_BATCH, TRANSFER_SINGLE_TOPIC as H_SINGLE, loadWithdrawalHistory, type RpcLog, type TokenLogCheck } from '../src/lib/history';
import { blocking, destinationsFromHistory, withdrawChecks, type GuardInput } from '../src/lib/guards';
import { NETS } from '../src/lib/chains';

const S = '0x1111111111111111111111111111111111111111' as Hex; // payment address
const S2 = '0x2222222222222222222222222222222222222222' as Hex; // another payment of the same user
const SENDER = '0x3333333333333333333333333333333333333333' as Hex; // `from` of the ERC-1155 move
const OPERATOR = '0x4444444444444444444444444444444444444444' as Hex; // moved it for SENDER (approved operator)
const RELAYER = '0x5555555555555555555555555555555555555555' as Hex; // sent the transaction
const NFT = '0x6666666666666666666666666666666666666666' as Hex; // the ERC-1155 contract
const CALLER = '0x7777777777777777777777777777777777777777' as Hex; // called the Announcer
const KEY = '0x8888888888888888888888888888888888888888' as Hex;
const FRESH = '0x9999999999999999999999999999999999999999' as Hex;
const D = '0xdddddddddddddddddddddddddddddddddddddddd';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}` as Hex;
const word = (n: bigint) => n.toString(16).padStart(64, '0');
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const low = (a: string) => a.toLowerCase();

test('the ERC-1155 event topics are the standard ones', () => {
  assert.equal(TRANSFER_SINGLE_TOPIC, toEventSelector('TransferSingle(address,address,address,uint256,uint256)'));
  assert.equal(TRANSFER_BATCH_TOPIC, toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])'));
  assert.equal(H_SINGLE, TRANSFER_SINGLE_TOPIC);
  assert.equal(H_BATCH, TRANSFER_BATCH_TOPIC);
});

/** A node that answers eth_getLogs filters like a real one: null = any, a list = any of them. */
function reader(logs: FundLog[], txs: Record<string, { from: Hex; to: Hex | null; value: bigint; block: bigint }>): FundingReader & { asked: unknown[][] } {
  const asked: unknown[][] = [];
  const match = (want: Hex | Hex[] | null | undefined, got: string) =>
    want === null || want === undefined || (Array.isArray(want) ? want.map(low).includes(got) : low(want) === got);
  return {
    asked,
    head: async () => 1_000n,
    balance: async () => 0n,
    nonce: async () => 0,
    getLogs: async ({ fromBlock, toBlock, topics }) => {
      asked.push(topics);
      return logs.filter((l) => {
        const b = BigInt(l.blockNumber as bigint);
        const t = (l.topics ?? []).map((x) => low(x ?? ''));
        return b >= fromBlock && b <= toBlock && topics.every((want, i) => match(want, t[i] ?? ''));
      });
    },
    tx: async (hash) => (txs[hash] ? { from: txs[hash].from, to: txs[hash].to, value: txs[hash].value, blockNumber: txs[hash].block } : null),
    succeeded: async (hash) => (txs[hash] ? true : null),
    blockTxs: async () => [],
    tokenBalance: async () => Promise.reject(new Error('not an ERC-20')),
  };
}
const single = (tx: Hex, block: bigint): FundLog => ({
  address: NFT,
  topics: [TRANSFER_SINGLE_TOPIC, pad(OPERATOR), pad(SENDER), pad(S)],
  data: `0x${word(7n)}${word(1n)}`,
  blockNumber: block,
  transactionHash: tx,
  logIndex: 4,
});
const batch = (tx: Hex, block: bigint): FundLog => ({
  address: NFT,
  topics: [TRANSFER_BATCH_TOPIC, pad(OPERATOR), pad(SENDER), pad(S)],
  data: `0x${word(64n)}${word(160n)}${word(1n)}${word(7n)}${word(1n)}${word(1n)}`,
  blockNumber: block,
  transactionHash: tx,
  logIndex: 9,
});
const guard = (g: Partial<GuardInput>): GuardInput => ({
  destination: FRESH,
  stealthAddress: S,
  walletAddress: KEY,
  payerKnown: true,
  ownStealthAddresses: [S, S2],
  usedDestinations: [],
  historyComplete: true,
  isToken: false,
  hasGas: true,
  now: 10 * 3600_000,
  ...g,
});

for (const [name, log] of [
  ['TransferSingle', single],
  ['TransferBatch', batch],
] as const)
  test(`the report: an ERC-1155 ${name} to the payment address makes its operator, sender and transaction sender payers; H2 blocks them`, async () => {
    const PAY = h(1);
    const ANN = h(2);
    const r = reader([log(PAY, 100n)], {
      [PAY]: { from: RELAYER, to: NFT, value: 0n, block: 100n },
      [ANN]: { from: CALLER, to: null, value: 0n, block: 100n },
    });
    const all = await readFunding(r, [{ address: S, announcements: [{ txHash: ANN, caller: CALLER, blockNumber: 100n }] }], { startBlock: 0n });
    const f = all[low(S)];
    assert.equal(f.tokens.length, 1);
    assert.equal(f.tokens[0].kind, 'erc1155');
    assert.equal(f.tokens[0].from, low(SENDER));
    assert.equal(f.tokens[0].operator, low(OPERATOR));
    assert.equal(f.tokens[0].txFrom, low(RELAYER));
    for (const p of [SENDER, OPERATOR, RELAYER, CALLER]) assert.ok(f.payers.includes(low(p) as Hex), `payer ${p}`);
    assert.equal(f.payersKnown, true, String(f.gap));
    // the payment shows as a token this app cannot withdraw, so H5 treats it as a token payment
    assert.equal(paymentView([], f).assetUnknown, 'nft');
    // H2: every one of them is blocked as a destination
    for (const p of [SENDER, OPERATOR, RELAYER]) {
      const c = withdrawChecks(guard({ destination: p, payers: f.payers }));
      assert.equal(c.find((x) => x.id === 'H2')!.level, 'block', p);
      assert.equal(blocking(c), true);
    }
    assert.equal(withdrawChecks(guard({ payers: f.payers })).find((x) => x.id === 'H2')!.level, 'ok', 'a fresh destination');
    // one query for Transfer (to in topic 2) and one for both ERC-1155 events (to in topic 3)
    assert.ok(r.asked.some((t) => t[0] === TRANSFER && t[1] === null && low(String(t[2])) === low(pad(S))));
    assert.ok(
      r.asked.some((t) => Array.isArray(t[0]) && t[0].includes(TRANSFER_SINGLE_TOPIC) && t[0].includes(TRANSFER_BATCH_TOPIC) && t[1] === null && t[2] === null && low(String(t[3])) === low(pad(S))),
    );
  });

test('an ERC-1155 log to another address, or a malformed one, adds no payer', async () => {
  const PAY = h(1);
  const elsewhere: FundLog = { ...single(PAY, 100n), topics: [TRANSFER_SINGLE_TOPIC, pad(OPERATOR), pad(SENDER), pad(S2)] };
  const short: FundLog = { ...single(PAY, 100n), topics: [TRANSFER_SINGLE_TOPIC, pad(OPERATOR), pad(S)] };
  const r = reader([elsewhere, short], { [PAY]: { from: RELAYER, to: NFT, value: 0n, block: 100n } });
  const f = (await readFunding(r, [{ address: S, announcements: [] }], { startBlock: 0n }))[low(S)];
  assert.equal(f.tokens.length, 0);
  assert.ok(!f.payers.includes(low(OPERATOR) as Hex));
});

// ------------------------------------------------------------------ H3: ERC-1155 moved out by an approved operator

const net = NETS[0];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
function explorer(transfers: unknown[]) {
  globalThis.fetch = (async (u: string) => {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${low(S)}/token-transfers`)) return json({ items: transfers, next_page_params: null });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
}
const nodeWith = (logs: RpcLog[]): TokenLogCheck => ({
  node: {
    getCode: async () => '0x', // an address without code (0.2.11)
    blockNumber: async () => 1_000n,
    getLogs: async (q) => logs.filter((l) => (l.topics ?? []).every((t, i) => q.topics[i] === undefined || q.topics[i] === null || low(String(q.topics[i])) === low(t ?? ''))),
  },
  fromBlock: 0n,
});

test('H3: an ERC-1155 an operator moved out of S (nonce 0) that the explorer has not indexed: history incomplete, never unused', async () => {
  const MOVE = h(5);
  const out: RpcLog = { address: NFT, transactionHash: MOVE, logIndex: '0x3', topics: [TRANSFER_SINGLE_TOPIC, pad(OPERATOR), pad(S), pad(D)] };
  explorer([]);
  const lag = await loadWithdrawalHistory(net, [S], undefined, { [S]: 0 }, nodeWith([out]), [S]);
  assert.equal(lag.ok, false, 'the node shows a move the explorer lacks');
  explorer([{ transaction_hash: MOVE, log_index: 3, from: { hash: S }, to: { hash: D } }]);
  const caught = await loadWithdrawalHistory(net, [S], undefined, { [S]: 0 }, nodeWith([out]), [S]);
  assert.equal(caught.ok, true);
  assert.deepEqual(destinationsFromHistory([S, S2], caught.history), [D]);
  const c = withdrawChecks(guard({ stealthAddress: S2, destination: D, payer: CALLER, usedDestinations: destinationsFromHistory([S, S2], caught.history) }));
  assert.equal(c.find((x) => x.id === 'H3')!.level, 'warn');
});
