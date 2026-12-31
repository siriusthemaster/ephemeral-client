// A Blockscout list that is cut short is never read as a complete one. The payment scan, the registrant list (H1), the
// past withdrawals (H3) and the incoming transfers (H2) all page through the explorer; a page without a list, or an
// empty page that still names a next one, used to end the list as if everything had been read.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeEventTopics, type Hex, type PublicClient } from 'viem';
import { announcerAbi, registryAbi } from '../src/lib/abi';
import { fromBlockscout, registrantsOf } from '../src/lib/announcements';
import type { Net } from '../src/lib/chains';
import { blockscoutIncoming, blockscoutOutgoing, blockscoutTokensIn } from '../src/lib/funding';
import { loadWithdrawalHistory, type TokenLogCheck } from '../src/lib/history';
import { scan } from '../src/lib/scan';
import { generateStealthAddress, keysFromSignature, metaAddressOf, metadataForETH, parseMetaAddress } from '../src/lib/stealth';

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const BASE = 'http://bs.invalid/api/v2';
const net = { key: 'mainnet', label: 'test', chain: { id: 1 }, rpc: 'http://rpc.invalid', blockscout: BASE, explorer: '', announcerStartBlock: 0n } as unknown as Net;
const ME = `0x${'a1'.repeat(20)}` as Hex;
const OTHER = `0x${'b2'.repeat(20)}` as Hex;
const META = `0x${'02'.repeat(66)}` as Hex;
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const next = { block_number: 5, index: 1, items_count: 50 };

/** Serves `first` for the first page of every list, then `second` for the page its next_page_params name. */
function serve(first: unknown, second: unknown, status = 200) {
  globalThis.fetch = (async (input: string | URL) => {
    const later = new URL(String(input)).searchParams.has('items_count');
    return new Response(JSON.stringify(later ? second : first), { status: later ? status : 200 });
  }) as typeof fetch;
}

/** The ways a list stops in the middle. */
const CUTS: [string, unknown][] = [
  ['an empty page that names a next one', { items: [], next_page_params: { ...next, items_count: 100 } }],
  ['a page without a list', { message: 'Something went wrong' }],
  ['a null body', null],
];
const END = { items: [], next_page_params: null };

const announcement = {
  topics: encodeEventTopics({ abi: announcerAbi, eventName: 'Announcement', args: { schemeId: 1n, stealthAddress: ME, caller: OTHER } }),
  data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], ['0x02', '0x01']),
  transaction_hash: tx(1),
  block_number: 9,
};
const registration = {
  topics: encodeEventTopics({ abi: registryAbi, eventName: 'StealthMetaAddressSet', args: { registrant: OTHER, schemeId: 1n } }),
  data: encodeAbiParameters([{ type: 'bytes' }], [META]),
  transaction_hash: tx(2),
  block_number: 9,
};
const transfer = { hash: tx(3), transaction_hash: tx(3), from: { hash: OTHER }, to: { hash: ME }, value: '5', block_number: 9 };
const sent = { hash: tx(4), transaction_hash: tx(4), log_index: 0, from: { hash: ME }, to: { hash: OTHER }, value: '5', raw_input: '0x', block_number: 9 };

const readScan = async () => {
  let n = 0;
  for await (const batch of fromBlockscout(net, 0)) n += batch.length;
  return n;
};
const tokenLogs: TokenLogCheck = { node: { getLogs: async () => [], blockNumber: async () => 10n, getCode: async () => '0x' }, fromBlock: 0n };
const history = () => loadWithdrawalHistory(net, [ME], undefined, { [ME]: 1 }, tokenLogs, [ME]);

for (const [name, cut] of CUTS) {
  test(`scan: ${name} is not the end of the list`, async () => {
    serve({ items: [announcement], next_page_params: next }, cut);
    await assert.rejects(readScan(), /Blockscout/);
  });

  test(`H1 registrants: ${name} is an unread list`, async () => {
    serve({ items: [registration], next_page_params: next }, cut);
    assert.equal(await registrantsOf(net, META, 1n), null);
  });

  test(`H2 incoming transfers: ${name} is an unread list`, async () => {
    serve({ items: [transfer], next_page_params: next }, cut);
    await assert.rejects(blockscoutTokensIn(BASE)(ME));
    await assert.rejects(blockscoutIncoming(BASE)(ME));
    serve({ items: [sent], next_page_params: next }, cut);
    await assert.rejects(blockscoutOutgoing(BASE)(ME));
  });

  test(`H3 past withdrawals: ${name} is an incomplete history`, async () => {
    serve({ items: [sent], next_page_params: next }, cut);
    assert.equal((await history()).ok, false);
  });
}

test('H2 incoming transfers: a 404 in the middle of the list is not its end', async () => {
  serve({ items: [transfer], next_page_params: next }, {}, 404);
  await assert.rejects(blockscoutTokensIn(BASE)(ME));
});

test('H2 incoming transfers: a 404 on the first page is an address the explorer has never seen', async () => {
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  assert.deepEqual(await blockscoutTokensIn(BASE)(ME), []);
});

test('scan: a list longer than the page cap is not read as complete', async () => {
  let pages = 0;
  globalThis.fetch = (async () => {
    pages++;
    return new Response(JSON.stringify({ items: [announcement], next_page_params: { ...next, items_count: pages * 50 } }));
  }) as typeof fetch;
  await assert.rejects(readScan(), /Blockscout/);
  assert.equal(pages, 2000);
});

test('complete lists still read to the end, over one page and over two', async () => {
  for (const [first, second] of [
    [(item: unknown) => ({ items: [item], next_page_params: null }), END],
    [(item: unknown) => ({ items: [item], next_page_params: next }), END],
  ] as [(i: unknown) => unknown, unknown][]) {
    serve(first(announcement), second);
    assert.equal(await readScan(), 1);
    serve(first(registration), second);
    assert.deepEqual((await registrantsOf(net, META, 1n))?.map((a) => a.toLowerCase()), [OTHER]);
    serve(first(transfer), second);
    assert.equal((await blockscoutTokensIn(BASE)(ME)).length, 1);
    serve(first(sent), second);
    assert.equal((await history()).ok, true);
  }
});

test('scan: payments behind the cut are read from the node, and the ones already read count once', async () => {
  const keys = keysFromSignature(`0x${'11'.repeat(32)}${'22'.repeat(32)}1b` as Hex);
  const mk = (block: number) => ({ block, g: generateStealthAddress(parseMetaAddress(metaAddressOf(keys))) });
  const recent = mk(990_000);
  const old = mk(910_000);
  const args = (p: typeof old) => ({ schemeId: 1n, stealthAddress: p.g.stealthAddress, caller: OTHER, ephemeralPubKey: p.g.ephemeralPublicKey, metadata: metadataForETH(p.g.viewTag, 5n) });
  const item = {
    topics: encodeEventTopics({ abi: announcerAbi, eventName: 'Announcement', args: { schemeId: 1n, stealthAddress: recent.g.stealthAddress, caller: OTHER } }),
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [args(recent).ephemeralPubKey, args(recent).metadata]),
    transaction_hash: tx(recent.block),
    block_number: recent.block,
  };
  const client = {
    getBlockNumber: async () => 1_000_000n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      [old, recent].filter((p) => BigInt(p.block) >= fromBlock && BigInt(p.block) <= toBlock).map((p) => ({ args: args(p), transactionHash: tx(p.block), blockNumber: BigInt(p.block) })),
  } as unknown as PublicClient;
  for (const [, cut] of CUTS) {
    globalThis.fetch = (async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/blocks')) return new Response(JSON.stringify({ items: [{ height: 1_000_000 }] }));
      return new Response(JSON.stringify(u.searchParams.has('items_count') ? cut : { items: [item], next_page_params: next }));
    }) as typeof fetch;
    let checked = 0;
    const found = await scan({ ...net, announcerStartBlock: 900_000n }, client, keys, null, 'blockscout', (p) => (checked = p.checked));
    assert.deepEqual(found.map((f) => f.stealthAddress).sort(), [old.g.stealthAddress, recent.g.stealthAddress].sort());
    assert.equal(checked, 2);
  }
});
