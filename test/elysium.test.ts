// Elysium (beta, 0.2.16): the Kinetiq HYPE L2, chain 99901. Standard contracts at the Ethereum addresses since 5 Nov.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETS, netVisible, netByChainId } from '../src/lib/chains';
import { scan } from '../src/lib/scan';

const ely = NETS.find((n) => n.key === 'elysium')!;

test('Elysium is a beta network read over RPC, with HYPE as its native currency', () => {
  assert.equal(ely.chain.id, 99901);
  assert.equal(ely.chain.nativeCurrency.symbol, 'HYPE');
  assert.equal(ely.blockscout, null, 'the explorer is partner-gated: scans and checks read over RPC');
  assert.equal(ely.announcerStartBlock, 781319n, 'the Announcer creation block');
  assert.equal(netByChainId(99901)?.key, 'elysium');
  assert.equal(netVisible(ely, { dev: false, l2: false }), false, 'hidden without ?l2');
  assert.equal(netVisible(ely, { dev: false, l2: true }), true);
});

test('Elysium: "Last 7 days" reaches back 7 days of 0.15 s blocks, and never before the Announcer', async () => {
  const froms: bigint[] = [];
  const mk = (head: bigint) =>
    ({
      getBlockNumber: async () => head,
      getLogs: async (q: { fromBlock: bigint }) => {
        froms.push(q.fromBlock);
        return [];
      },
    }) as never;
  await scan(ely, mk(10_000_000n), {} as never, 7, 'rpc', () => {});
  assert.equal(froms[froms.length - 1], 10_000_000n - 7n * 567_000n);
  froms.length = 0;
  await scan(ely, mk(3_000_000n), {} as never, 30, 'rpc', () => {});
  assert.ok(froms.every((f) => f >= 781319n), 'a range longer than the chain starts at the Announcer');
});
