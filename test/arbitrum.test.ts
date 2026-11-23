// Arbitrum One (beta, 0.2.17): chain 42161. Standard contracts at the Ethereum addresses since 7 Jun 2024 (CREATE2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arbitrum } from 'viem/chains';
import { NETS, netVisible, netByChainId, netByKey } from '../src/lib/chains';
import { scan } from '../src/lib/scan';

const arb = NETS.find((n) => n.key === 'arbitrum')!;

test('Arbitrum is a beta network with ETH as its native currency, read over RPC', () => {
  assert.ok(arb, 'NETS has an arbitrum entry');
  assert.equal(arb.label, 'Arbitrum (beta)');
  assert.equal(arb.chain.id, 42161);
  assert.equal(arb.chain, arbitrum, "viem's Arbitrum One definition");
  assert.equal(arb.chain.nativeCurrency.symbol, 'ETH');
  assert.equal(arb.rpc, 'https://arb1.arbitrum.io/rpc', "viem's default public RPC");
  assert.equal(arb.rpc, arbitrum.rpcUrls.default.http[0]);
  assert.equal(arb.blockscout, null, 'Blockscout API not confirmed yet: scans and checks read over RPC');
  assert.equal(arb.explorer, 'https://arbiscan.io');
  assert.equal(arb.announcerStartBlock, 219468264n, 'the Announcer creation block on Arbitrum One');
  assert.equal(arb.blocksPerDay, 345_600n, '250 ms blocks at most');
  assert.equal(arb.beta, true);
  assert.ok(!arb.dev);
  assert.equal(netByChainId(42161)?.key, 'arbitrum');
  assert.equal(netByKey('arbitrum'), arb);
  assert.equal(netVisible(arb, { dev: false, l2: false }), false, 'hidden without ?l2');
  assert.equal(netVisible(arb, { dev: false, l2: true }), true);
  assert.equal(netVisible(arb, { dev: true, l2: false }), true);
});

test('Arbitrum: "Last 7 days" reaches back 7 days of 250 ms blocks, and never before the Announcer', async () => {
  const froms: bigint[] = [];
  const mk = (head: bigint) =>
    ({
      getBlockNumber: async () => head,
      getLogs: async (q: { fromBlock: bigint }) => {
        froms.push(q.fromBlock);
        return [];
      },
    }) as never;
  await scan(arb, mk(522_512_204n), {} as never, 7, 'rpc', () => {});
  assert.equal(froms[froms.length - 1], 522_512_204n - 7n * 345_600n);
  froms.length = 0;
  // 4 days of blocks above the Announcer: a 30 day range starts at the Announcer, not at block 0
  await scan(arb, mk(219_468_264n + 4n * 345_600n), {} as never, 30, 'rpc', () => {});
  assert.ok(froms.length > 0);
  assert.ok(froms.every((f) => f >= 219468264n), 'a range longer than the chain history starts at the Announcer');
});

test('Arbitrum: no Blockscout, so the scan reads the node even when Blockscout is picked as the source', async () => {
  let logs = 0;
  const c = {
    getBlockNumber: async () => 522_512_204n,
    getLogs: async () => {
      logs++;
      return [];
    },
  } as never;
  await scan(arb, c, {} as never, 1, 'blockscout', () => {});
  assert.ok(logs > 0, 'eth_getLogs over the node');
});
