// 0.2.18 (bug bounty 11 Nov, reconstructed 23 Nov from the live 0.2.18 build): H1 and H5 when the ERC-6538 registry
// list cannot be read, the per-address registry answer, and the connected wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withdrawChecks, H1_REGISTRY_UNREAD, H5_REGISTRY_UNREAD, type GuardInput } from '../src/lib/guards';
import { traceEthMoves } from '../src/lib/funding';

const KEY = '0x1111111111111111111111111111111111111111' as const;
const DEST = '0x2222222222222222222222222222222222222222' as const;
const SA = '0x3333333333333333333333333333333333333333' as const;
const PAYER = '0x4444444444444444444444444444444444444444' as const;
const GAS = '0x5555555555555555555555555555555555555555' as const;
const CONNECTED = '0x6666666666666666666666666666666666666666' as const;

const base = (over: Partial<GuardInput> = {}): GuardInput => ({
  destination: DEST,
  stealthAddress: SA,
  walletAddress: KEY,
  registrants: [],
  payers: [PAYER],
  payerKnown: true,
  ownStealthAddresses: [SA],
  usedDestinations: [],
  historyComplete: true,
  isToken: false,
  hasGas: true,
  now: 0,
  ...over,
});
const h = (id: string, g: GuardInput) => withdrawChecks(g).find((c) => c.id === id)!;

test('H1: registry list unread (null) blocks unless the destination was read and has no meta-address', () => {
  assert.equal(h('H1', base({ registrants: null })).text, H1_REGISTRY_UNREAD);
  assert.equal(h('H1', base({ registrants: null, registered: { [DEST.toLowerCase()]: null } })).level, 'block');
  // an empty list that was read is not "unread"
  assert.equal(h('H1', base({ registrants: [] })).level, 'ok');
});

test('H1: a destination with a registered meta-address blocks; the connected wallet blocks with its own text', () => {
  const r = h('H1', base({ registered: { [DEST.toLowerCase()]: true } }));
  assert.equal(r.level, 'block');
  assert.match(r.text, /ERC-6538 registry/);
  const w = h('H1', base({ wallets: [DEST] }));
  assert.equal(w.level, 'block');
  assert.match(w.text, /connected wallet/);
  assert.equal(h('H1', base({ wallets: [CONNECTED] })).level, 'ok');
});

test('H5: gas from a registered address blocks; with the registry unread an unchecked gas sender blocks', () => {
  const tok = { isToken: true, token: { hasCode: true, standardTransfer: true }, gasFrom: [GAS] } as Partial<GuardInput>;
  const reg = h('H5', base({ ...tok, registered: { [GAS.toLowerCase()]: true } }));
  assert.equal(reg.level, 'block');
  assert.match(reg.text, /stealth meta-address in the registry/);
  assert.equal(h('H5', base({ ...tok, registrants: null })).text, H5_REGISTRY_UNREAD);
  assert.equal(h('H5', base({ ...tok, registrants: [] })).level, 'ok');
});

test('traceEthMoves: value frames at any depth, reverted frames move nothing, malformed traces are unread', () => {
  const t = {
    type: 'CALL', from: PAYER, to: KEY, value: '0x0',
    calls: [
      { type: 'CALL', from: KEY, to: SA, value: '0x10' },
      { type: 'CALL', from: KEY, to: DEST, value: '0x5', error: 'execution reverted', calls: [{ type: 'CALL', from: DEST, to: SA, value: '0x1' }] },
      { type: 'STATICCALL', from: KEY, to: GAS },
    ],
  };
  assert.deepEqual(traceEthMoves(t), [{ from: KEY.toLowerCase(), to: SA.toLowerCase(), value: 16n }]);
  assert.equal(traceEthMoves({ type: 'CALL', from: PAYER, to: SA, value: 'zz' }), null);
  assert.equal(traceEthMoves(null), null);
});
