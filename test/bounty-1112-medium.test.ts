// Bug bounty 11 Dec (Medium): CLIENT-03 registration read-back, H3 collector memory merge / completeness / generations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import * as io from '../src/lib/io';
import { ScanMemory, collectorInput } from '../src/lib/collector';

const H = `0x${'ab'.repeat(32)}` as Hex;
const ME = '0x1111111111111111111111111111111111111111' as Hex;
const META = `0x${'02'.repeat(33)}${'03'.repeat(33)}` as Hex;
const OTHER = `0x${'02'.repeat(33)}${'04'.repeat(33)}` as Hex;
const regLog = { address: '0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538', topics: [], data: '0x' };

const chain = (onChain: Hex | 'throw', calls: { blockNumber?: bigint }[] = []) =>
  ({
    waitForTransactionReceipt: async () => ({ status: 'success', logs: [regLog], blockNumber: 123n }),
    readContract: async (p: { blockNumber?: bigint }) => {
      calls.push({ blockNumber: p.blockNumber });
      if (onChain === 'throw') throw new Error('rpc down');
      return onChain;
    },
  }) as never;

test('CLIENT-03: registration whose registry entry matches what was sent passes, read at the receipt block', async () => {
  const calls: { blockNumber?: bigint }[] = [];
  await io.waitRegistration(chain(META, calls), H, { registrant: ME, meta: META });
  assert.equal(calls[0].blockNumber, 123n);
  await io.waitRegistration(chain(META.toUpperCase().replace('0X', '0x') as Hex), H, { registrant: ME, meta: META });
});

test('CLIENT-03: a different meta-address in the registry after a successful receipt throws', async () => {
  await assert.rejects(io.waitRegistration(chain(OTHER), H, { registrant: ME, meta: META }), /different meta-address/);
});

test('CLIENT-03: an empty registry entry after a successful receipt throws', async () => {
  await assert.rejects(io.waitRegistration(chain('0x'), H, { registrant: ME, meta: META }), /different meta-address/);
});

test('CLIENT-03: a registry that cannot be read back is not reported as registered', async () => {
  await assert.rejects(io.waitRegistration(chain('throw'), H, { registrant: ME, meta: META }), /could not be read back/);
});

const SA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Hex;
const SB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex;
const SC = '0xcccccccccccccccccccccccccccccccccccccccc' as Hex;
const D1 = '0xd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1' as Hex;
const D2 = '0xd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2' as Hex;
const low = (x: string) => x.toLowerCase();

test('H3: a shorter rescan of the same network merges, it does not forget earlier payments or destinations', () => {
  const m = new ScanMemory();
  const g1 = m.begin('m', 'mainnet');
  m.remember('m', 'mainnet', [SA, SB], [{ from: SB, to: D1 }], { gen: g1, complete: true });
  const g2 = m.begin('m', 'mainnet');
  m.remember('m', 'mainnet', [SA], [], { gen: g2, complete: false }); // 7 day rescan: SB out of range
  const x = collectorInput(m, 'm', 'mainnet', SA, [SA], []);
  assert.ok(x.own.map(low).includes(low(SB)), 'SB still known');
  assert.deepEqual(x.used.map(low), [low(D1)], 'SB -> D1 still a link for SA');
});

test('H3: network change keeps the other network and its completeness', () => {
  const m = new ScanMemory();
  m.remember('m', 'base', [SC], [{ from: SC, to: D2 }], { gen: m.begin('m', 'base'), complete: false });
  const x = collectorInput(m, 'm', 'mainnet', SA, [SA], []);
  assert.deepEqual(x.used.map(low), [low(D2)]);
  assert.deepEqual(x.othersIncomplete, ['base']);
  m.remember('m', 'base', [SC], [], { gen: m.begin('m', 'base'), complete: true });
  assert.deepEqual(collectorInput(m, 'm', 'mainnet', SA, [SA], []).othersIncomplete, []);
  assert.deepEqual(collectorInput(m, 'm', 'mainnet', SA, [SA], []).used.map(low), [low(D2)], 'merged, not replaced');
});

test('H3: a stale (older generation) or aborted scan never clobbers a newer one', () => {
  const m = new ScanMemory();
  const old = m.begin('m', 'mainnet');
  const fresh = m.begin('m', 'mainnet');
  assert.equal(m.remember('m', 'mainnet', [SB], [{ from: SB, to: D1 }], { gen: fresh, complete: true }), true);
  assert.equal(m.remember('m', 'mainnet', [], [], { gen: old, complete: false }), false, 'stale write dropped');
  assert.equal(m.current('m', 'mainnet', old), false);
  const o = m.others('m', 'base');
  assert.deepEqual(o.incomplete, [], 'completeness of the newer scan kept');
  assert.deepEqual(o.history, [{ from: SB, to: D1 }]);
});

test('H3: withdrawals in this tab are deduplicated and forgotten with the keys', () => {
  const m = new ScanMemory();
  m.withdrawal('m', 'base', { from: SB, to: D1 });
  m.withdrawal('m', 'base', { from: SB.toUpperCase().replace('0X', '0x'), to: D1 });
  assert.equal(m.others('m', 'mainnet').history.length, 1);
  m.clear();
  assert.equal(m.others('m', 'mainnet').history.length, 0);
  assert.equal(m.begin('m', 'base'), 1, 'generations reset too');
});
