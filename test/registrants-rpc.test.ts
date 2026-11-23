// D13 (9 Nov): with "Read from: RPC" the H1 registry lookup reads the node, never Blockscout. registrantsOfRpc reads the
// Registry's StealthMetaAddressSet logs for scheme 1 from the Announcer's start block to the head, shrinks the range when
// the node limits it, keeps only the registrants of this meta-address (each once), and gives null when it cannot finish.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { registrantsOfRpc } from '../src/lib/announcements';
import { REGISTRY } from '../src/lib/abi';
import { netByKey } from '../src/lib/chains';

const META = ('0x' + '02'.padEnd(66, 'a') + '03'.padEnd(66, 'b')) as Hex;
const OTHER_META = ('0x' + '02'.padEnd(66, 'c') + '03'.padEnd(66, 'd')) as Hex;
const A = '0x1111111111111111111111111111111111111111' as Hex;
const B = '0x2222222222222222222222222222222222222222' as Hex;
const C = '0x3333333333333333333333333333333333333333' as Hex;

type Ev = { block: bigint; registrant: Hex; schemeId: bigint; meta: Hex };
function fakeNode(head: bigint, events: Ev[], maxRange = 1_000_000n, failAll = false) {
  const calls: { fromBlock: bigint; toBlock: bigint; address: string; schemeId: unknown }[] = [];
  return {
    calls,
    client: {
      getBlockNumber: async () => head,
      getLogs: async (q: any) => {
        calls.push({ fromBlock: q.fromBlock, toBlock: q.toBlock, address: q.address, schemeId: q.args?.schemeId });
        if (failAll) throw new Error('node down');
        if ((q.toBlock as bigint) - (q.fromBlock as bigint) + 1n > maxRange) throw new Error('block range too large');
        return events
          .filter((e) => e.block >= q.fromBlock && e.block <= q.toBlock && (q.args?.schemeId === undefined || e.schemeId === q.args.schemeId))
          .map((e) => ({ args: { registrant: e.registrant, schemeId: e.schemeId, stealthMetaAddress: e.meta }, blockNumber: e.block }));
      },
    } as any,
  };
}

test('registrantsOfRpc: every wallet that published this meta-address, each once, from the node only', async () => {
  const net = netByKey('base');
  const s = net.announcerStartBlock;
  const { client, calls } = fakeNode(s + 120_000n, [
    { block: s + 10n, registrant: A, schemeId: 1n, meta: META },
    { block: s + 60_000n, registrant: B, schemeId: 1n, meta: META.toUpperCase().replace('0X', '0x') as Hex },
    { block: s + 70_000n, registrant: A, schemeId: 1n, meta: META },
    { block: s + 80_000n, registrant: C, schemeId: 1n, meta: OTHER_META },
    { block: s + 90_000n, registrant: C, schemeId: 2n, meta: META },
  ]);
  const r = await registrantsOfRpc(net, client, META, 1n);
  assert.deepEqual(new Set(r), new Set([A, B]));
  assert.equal(r!.length, 2);
  assert.ok(calls.every((c) => c.address === REGISTRY && c.schemeId === 1n));
  assert.equal(calls[calls.length - 1].fromBlock, s, 'reads down to the start block');
  assert.equal(calls[0].toBlock, s + 120_000n, 'starts at the head');
});

test('registrantsOfRpc: a node that limits the range gets smaller ranges, nothing is skipped', async () => {
  const net = netByKey('mainnet');
  const s = net.announcerStartBlock;
  const { client, calls } = fakeNode(s + 30_000n, [{ block: s + 5n, registrant: B, schemeId: 1n, meta: META }], 2_000n);
  const r = await registrantsOfRpc(net, client, META, 1n);
  assert.deepEqual(r, [B]);
  const ok = calls.filter((c) => c.toBlock - c.fromBlock + 1n <= 2_000n).sort((x, y) => (x.fromBlock < y.fromBlock ? -1 : 1));
  for (let i = 1; i < ok.length; i++) assert.equal(ok[i].fromBlock, ok[i - 1].toBlock + 1n, 'ranges are contiguous');
  assert.equal(ok[0].fromBlock, s);
  assert.equal(ok[ok.length - 1].toBlock, s + 30_000n);
});

test('registrantsOfRpc: null when the node fails or the read would take too many requests', async () => {
  const net = netByKey('base');
  const s = net.announcerStartBlock;
  assert.equal(await registrantsOfRpc(net, fakeNode(s + 10n, [], 1_000_000n, true).client, META, 1n), null);
  assert.equal(await registrantsOfRpc(net, fakeNode(s + 500_000n, []).client, META, 1n, undefined, 3), null);
  const ctrl = new AbortController();
  ctrl.abort();
  assert.equal(await registrantsOfRpc(net, fakeNode(s + 10n, []).client, META, 1n, ctrl.signal), null);
});

test('registrantsOfRpc: a head below the start block reads nothing and finds nobody', async () => {
  const net = netByKey('base');
  const { client, calls } = fakeNode(net.announcerStartBlock - 1n, []);
  assert.deepEqual(await registrantsOfRpc(net, client, META, 1n), []);
  assert.equal(calls.length, 0);
});
