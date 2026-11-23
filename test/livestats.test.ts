// 17.10: the live strip in the app header (src/lib/livestats.ts): hidden before launch, same rounding as /stats,
// sources by host, and nothing but a plain GET of public numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STATS_PAGE, fmtEth, fmtInt, statsSources, stripItems } from '../src/lib/livestats';

const LIVE = {
  live: true, ca: true, updatedAt: '2026-10-27T18:00:00.000Z',
  volume: { totalEth: '418.620000', h24Eth: '163.070000' },
  fees: { totalEth: '21.480000', h24Eth: '3.260000' },
  holders: 1093, traders: 1426,
};

test('live strip: hidden before launch, when switched off and on anything malformed', () => {
  assert.equal(stripItems({ live: false, ca: false, updatedAt: 'x' }), null);
  assert.equal(stripItems({ live: false, ca: true, growth: { earlyAccess: { members: 412 } } }), null, 'Early Access alone never shows the strip');
  assert.equal(stripItems({ live: false, ca: false, off: true }), null);
  assert.equal(stripItems({ ...LIVE, off: true }), null);
  assert.equal(stripItems(null), null);
  assert.equal(stripItems('live'), null);
  assert.equal(stripItems({ ...LIVE, holders: 'many' }), null);
  assert.equal(stripItems({ ...LIVE, volume: {} }), null);
  assert.equal(stripItems({ ...LIVE, fees: { totalEth: '-1' } }), null);
});

test('live strip: 24h volume, hook fees and holders, rounded like ephemeral.money/stats', () => {
  assert.deepEqual(stripItems(LIVE), [
    { key: 'vol24', label: '24h volume', value: '163.1', unit: 'ETH' },
    { key: 'fees', label: 'Hook fees', value: '21.48', unit: 'ETH' },
    { key: 'holders', label: 'Holders', value: '1,093', unit: '' },
  ]);
  assert.equal(fmtEth('0.034999'), '0.035');
  assert.equal(fmtEth('0'), '0');
  assert.equal(fmtEth('12345.6'), '12,346');
  assert.equal(fmtInt(1426.4), '1,426');
  for (const it of stripItems(LIVE) ?? []) assert.doesNotMatch(`${it.label} ${it.value}`, /[\u2013\u2014]/);
});

test('live strip: same origin proxy on ephemeral.money, the main site then the worker elsewhere', () => {
  assert.deepEqual(statsSources('ephemeral.money'), ['/api/stats.json']);
  assert.deepEqual(statsSources('app.ephemeral.money'), ['https://ephemeral.money/api/stats.json']);
  assert.deepEqual(statsSources('127.0.0.1'), ['https://ephemeral.money/api/stats.json']);
  assert.match(STATS_PAGE, /^https:\/\/ephemeral\.money\/stats\/\?ref=app$/);
});

test('live strip: the request carries nothing private (no credentials, no referrer, no wallet data)', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const block = app.slice(app.indexOf('function LiveStrip'), app.indexOf('export function App('));
  assert.ok(block.length > 500 && block.length < 4000, 'component found');
  assert.ok(block.includes("credentials: 'omit'") && block.includes("referrerPolicy: 'no-referrer'"), 'plain GET');
  assert.doesNotMatch(block, /account|keys|address|wallet/i, 'the strip never touches wallet state');
  assert.ok(app.includes('<LiveStrip />'), 'rendered in the header');
});
