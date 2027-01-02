// H3 across networks: a later scan of a network must not make the tab forget what an earlier one found there.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { ScanMemory, collectorInput } from '../src/lib/collector';
import { withdrawChecks, type GuardInput } from '../src/lib/guards';

const addr = (c: string) => `0x${c.repeat(40)}` as Hex;
const BASE_PAYMENT = addr('a'); // your payment on Base, being withdrawn
const OLD = addr('b'); // your older payment on mainnet
const RECENT = addr('c'); // your recent payment on mainnet
const COLLECTOR = addr('d'); // where OLD was withdrawn
const META = '0xmeta';

/** The H3 check for withdrawing the Base payment to `destination`, with Base itself fully scanned and read. */
const h3 = (mem: ScanMemory, destination: Hex) => {
  const x = collectorInput(mem, META, 'base', BASE_PAYMENT, [BASE_PAYMENT], []);
  const g: GuardInput = {
    destination,
    stealthAddress: BASE_PAYMENT,
    walletAddress: addr('1'),
    payers: [addr('2')],
    payerKnown: true,
    ownStealthAddresses: x.own,
    usedDestinations: x.used,
    historyComplete: true,
    isToken: false,
    hasGas: true,
    now: 0,
  };
  return withdrawChecks(g).find((c) => c.id === 'H3')!;
};

const scannedMainnet = () => {
  const mem = new ScanMemory();
  mem.remember(META, 'mainnet', [OLD, RECENT], []); // the scan
  mem.remember(META, 'mainnet', [OLD, RECENT], [{ from: OLD, to: COLLECTOR }]); // its history
  return mem;
};

test('a shorter scan of a network keeps the payment addresses an earlier, longer one found', () => {
  const mem = scannedMainnet();
  mem.remember(META, 'mainnet', [RECENT], []);
  assert.match(h3(mem, OLD).text, /another of your stealth addresses/);
  assert.match(h3(mem, RECENT).text, /another of your stealth addresses/);
});

test('a rescan whose history does not load (RPC source, explorer down) keeps the destinations already read', () => {
  const mem = scannedMainnet();
  mem.remember(META, 'mainnet', [OLD, RECENT], []);
  assert.match(h3(mem, COLLECTOR).text, /already sent another payment/);
});

test('a withdrawal made in this tab still counts after a scan that no longer lists its payment', () => {
  const mem = new ScanMemory();
  mem.remember(META, 'mainnet', [OLD, RECENT], []);
  mem.withdrawal(META, 'mainnet', { from: OLD, to: COLLECTOR });
  mem.remember(META, 'mainnet', [RECENT], []);
  assert.match(h3(mem, COLLECTOR).text, /already sent another payment/);
});

test('repeated scans add no duplicates, in any letter case, and do not change the lists passed in', () => {
  const mem = scannedMainnet();
  const own = [OLD.toUpperCase().replace('0X', '0x') as Hex, RECENT];
  const history = [{ from: OLD.toUpperCase().replace('0X', '0x'), to: COLLECTOR }];
  mem.remember(META, 'mainnet', own, history);
  const o = mem.others(META, 'base');
  assert.deepEqual(o.own, [OLD, RECENT]);
  assert.deepEqual(o.history, [{ from: OLD, to: COLLECTOR }]);
  assert.equal(own.length, 2);
  assert.equal(history.length, 1);
});

test('an unused destination stays ok, other keys see nothing, and clear() still forgets everything', () => {
  const mem = scannedMainnet();
  mem.remember(META, 'mainnet', [RECENT], []);
  assert.equal(h3(mem, addr('e')).level, 'ok');
  assert.deepEqual(mem.others('0xother', 'base'), { own: [], history: [] });
  mem.clear();
  assert.equal(h3(mem, OLD).level, 'ok');
  assert.equal(h3(mem, COLLECTOR).level, 'ok');
});
