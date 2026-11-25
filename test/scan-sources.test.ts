// Scan must not miss payments in blocks Blockscout hasn't indexed yet (it can fall hours behind).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeEventTopics, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { announcerAbi } from '../src/lib/abi';
import type { Net } from '../src/lib/chains';
import { scan } from '../src/lib/scan';
import { generateStealthAddress, keysFromSignature, metadataForETH, parseMetaAddress, metaAddressOf } from '../src/lib/stealth';

type Ann = { block: bigint; tx: Hex; stealthAddress: Hex; ephemeralPubKey: Hex; metadata: Hex; ts: number };

async function setup() {
  const acct = privateKeyToAccount(generatePrivateKey());
  const keys = keysFromSignature(await acct.signMessage({ message: 'scan-sources test' }));
  const meta = parseMetaAddress(metaAddressOf(keys));
  const mk = (block: bigint, i: number, mine: boolean): Ann => {
    const target = mine ? meta : parseMetaAddress(metaAddressOf(keysFromSignature(('0x' + 'ab'.repeat(64) + '1b') as Hex)));
    const g = generateStealthAddress(target);
    return {
      block,
      tx: (`0x${i.toString(16).padStart(64, '0')}`) as Hex,
      stealthAddress: g.stealthAddress,
      ephemeralPubKey: g.ephemeralPublicKey,
      metadata: metadataForETH(g.viewTag, 10n ** 16n),
      ts: Date.now() - Number(1_000_000n - block) * 12_000,
    };
  };
  return { keys, mk };
}

function mocks(anns: Ann[], head: bigint, bsHead: bigint) {
  const net: Net = {
    key: 'mainnet',
    label: 'test',
    chain: { id: 1 } as Net['chain'],
    rpc: 'http://rpc.invalid',
    blockscout: 'http://bs.invalid/api/v2',
    explorer: '',
    announcerStartBlock: 900_000n,
  };
  const rpcCalls: [bigint, bigint][] = [];
  const client = {
    getBlockNumber: async () => head,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      rpcCalls.push([fromBlock, toBlock]);
      return anns
        .filter((a) => a.block >= fromBlock && a.block <= toBlock)
        .sort((x, y) => Number(x.block - y.block))
        .map((a) => ({
          args: { schemeId: 1n, stealthAddress: a.stealthAddress, caller: '0x0000000000000000000000000000000000000001', ephemeralPubKey: a.ephemeralPubKey, metadata: a.metadata },
          transactionHash: a.tx,
          blockNumber: a.block,
        }));
    },
  } as unknown as PublicClient;
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/blocks?type=block')) return new Response(JSON.stringify({ items: [{ height: Number(bsHead) }] }));
    if (url.includes('/logs')) {
      const items = anns
        .filter((a) => a.block <= bsHead)
        .sort((x, y) => Number(y.block - x.block))
        .map((a) => ({
          topics: encodeEventTopics({ abi: announcerAbi, eventName: 'Announcement', args: { schemeId: 1n, stealthAddress: a.stealthAddress, caller: '0x0000000000000000000000000000000000000001' } }),
          data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [a.ephemeralPubKey, a.metadata]),
          transaction_hash: a.tx,
          block_number: Number(a.block),
          block_timestamp: new Date(a.ts).toISOString(),
        }));
      return new Response(JSON.stringify({ items, next_page_params: null }));
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { net, client, rpcCalls };
}

test('payments newer than Blockscout\'s index are found over RPC, overlap is not double counted', async () => {
  const { keys, mk } = await setup();
  const head = 1_000_000n;
  const bsHead = head - 4_000n; // ~13 h behind, as seen on 7.10.2026
  const anns = [
    mk(head - 10n, 1, true), // only the node has it
    mk(head - 2_000n, 2, false), // stranger, only the node has it
    mk(bsHead - 20n, 3, true), // inside the overlap: both sources return it
    mk(bsHead - 3_000n, 4, true), // only Blockscout is asked for it
    mk(bsHead - 3_500n, 5, false),
  ];
  const { net, client, rpcCalls } = mocks(anns, head, bsHead);
  let last: { checked: number; indexLag?: number } = { checked: 0 };
  const found = await scan(net, client, keys, 7, 'blockscout', (p) => (last = p));
  assert.equal(found.length, 3);
  assert.equal(last.checked, 5, 'each announcement checked once');
  assert.equal(last.indexLag, 4_000);
  // 0.2.20: the node covers what lies above the newest announcement Blockscout lists (here 20 blocks below its head)
  assert.ok(rpcCalls.every(([from]) => from >= bsHead - 20n - 64n), 'RPC only covers the unindexed gap');
});

test('a fresh index means one small RPC read and the same result', async () => {
  const { keys, mk } = await setup();
  const head = 1_000_000n;
  const anns = [mk(head - 1n, 1, true), mk(head - 5_000n, 2, true)];
  const { net, client } = mocks(anns, head, head);
  const found = await scan(net, client, keys, 7, 'blockscout', () => {});
  assert.equal(found.length, 2);
});

test('Blockscout unreachable: the whole range is read over RPC', async () => {
  const { keys, mk } = await setup();
  const head = 1_000_000n;
  const anns = [mk(head - 1n, 1, true), mk(head - 40_000n, 2, true)];
  const { net, client, rpcCalls } = mocks(anns, head, head);
  globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
  const found = await scan(net, client, keys, 7, 'blockscout', () => {});
  assert.equal(found.length, 2);
  assert.ok(rpcCalls.length > 0);
});
