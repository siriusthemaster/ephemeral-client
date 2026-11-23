// D13: Base and Base Sepolia exist as beta networks, hidden unless the page is opened with ?l2 (or ?dev).
import test from 'node:test';
import assert from 'node:assert/strict';
import { NETS, netByChainId, netByKey, netVisible } from '../src/lib/chains';

const off = { dev: false, l2: false };
const keys = (f: { dev: boolean; l2: boolean }) => NETS.filter((n) => netVisible(n, f)).map((n) => n.key);

test('default list is unchanged: Ethereum and Sepolia only', () => {
  assert.deepEqual(keys(off), ['mainnet', 'sepolia']);
});

test('?l2 adds the two Base networks, Elysium (0.2.16) and Arbitrum (0.2.17), still no local chain', () => {
  assert.deepEqual(keys({ dev: false, l2: true }), ['mainnet', 'sepolia', 'base', 'baseSepolia', 'elysium', 'arbitrum']);
});

test('?dev shows everything, ?dev alone also shows the beta networks', () => {
  assert.deepEqual(keys({ dev: true, l2: false }), ['mainnet', 'sepolia', 'base', 'baseSepolia', 'elysium', 'arbitrum', 'local']);
});

test('chain ids, explorers and start blocks', () => {
  const b = netByKey('base');
  const bs = netByKey('baseSepolia');
  assert.equal(b.chain.id, 8453);
  assert.equal(bs.chain.id, 84532);
  assert.equal(netByChainId(8453)?.key, 'base');
  assert.equal(netByChainId(84532)?.key, 'baseSepolia');
  assert.equal(b.announcerStartBlock, 15502414n);
  assert.equal(bs.announcerStartBlock, 7552655n);
  for (const n of [b, bs]) {
    assert.equal(n.beta, true);
    assert.ok(!n.dev);
    assert.match(n.rpc, /^https:\/\//);
    assert.match(n.explorer, /^https:\/\/(sepolia\.)?basescan\.org$/);
    assert.match(n.blockscout ?? '', /^https:\/\/base(-sepolia)?\.blockscout\.com\/api\/v2$/);
  }
});

test('network keys and chain ids are unique, and Ethereum stays the fallback', () => {
  assert.equal(new Set(NETS.map((n) => n.key)).size, NETS.length);
  assert.equal(new Set(NETS.map((n) => n.chain.id)).size, NETS.length);
  assert.equal(netByKey('nope').key, 'mainnet');
  assert.equal(NETS[0].key, 'mainnet');
});
