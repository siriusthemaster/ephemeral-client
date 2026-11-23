// Bug bounty 30.10 (reported as High): a 33-byte meta-address was accepted and read as one key doing both jobs, the
// viewing key taken equal to the spending key. A payment to such a truncated meta-address goes to an address the
// receiver's scan (which uses the real viewing key) never finds. Since 0.2.10 only the exact ERC-5564 scheme 1 format
// is accepted: 66 bytes, two compressed keys (02 or 03), both valid points; anything else is refused with a clear
// error before any payment, and generateStealthAddress refuses a malformed key pair whoever built it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1';
import { bytesToHex, type Hex, type PublicClient } from 'viem';
import { generateStealthAddress, keysFromSignature, metaAddressOf, parseMetaAddress, checkAnnouncement } from '../src/lib/stealth';
import { resolveRecipient } from '../src/lib/io';

const keys = keysFromSignature(`0x${'11'.repeat(32)}${'22'.repeat(32)}1b`);
const META = metaAddressOf(keys); // 0x + 132 hex: the valid 66-byte meta-address
const SPEND = keys.spendingPublicKey;
const noNetwork = new Proxy({}, { get: () => () => Promise.reject(new Error('no network in this test')) }) as unknown as PublicClient;

test('control: the 66-byte meta-address (bare or st:eth:) parses to its two keys', () => {
  for (const s of [META, `st:eth:${META}`, `  st:eth:${META}  `, META.toUpperCase().replace('0X', '0x')]) {
    const m = parseMetaAddress(s);
    assert.equal(m.spendingPublicKey.toLowerCase(), keys.spendingPublicKey.toLowerCase());
    assert.equal(m.viewingPublicKey.toLowerCase(), keys.viewingPublicKey.toLowerCase());
  }
  // and a payment to it is found by the receiver
  const g = generateStealthAddress(parseMetaAddress(META));
  assert.ok(checkAnnouncement(keys, { ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, stealthAddress: g.stealthAddress }));
});

test('the report: a 33-byte meta-address is refused with a clear error, never read as viewing key = spending key', () => {
  for (const s of [SPEND, `st:eth:${SPEND}`]) assert.throws(() => parseMetaAddress(s), /too short: it holds one key \(33 bytes\)/);
  // why it matters: a payment built that way is invisible to the receiver's scan
  const g = generateStealthAddress({ spendingPublicKey: SPEND, viewingPublicKey: SPEND });
  assert.equal(checkAnnouncement(keys, { ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, stealthAddress: g.stealthAddress }), null);
});

test('every other length or shape is refused with a clear error', () => {
  const hex = META.slice(2);
  const cases: [string, RegExp][] = [
    [`0x${hex.slice(0, 130)}`, /expected 66 bytes .* got 65 bytes/],
    [`0x${hex}00`, /expected 66 bytes .* got 67 bytes/],
    [`0x${hex.slice(0, 131)}`, /got 131 hex characters/],
    ['0x', /got 0 bytes/],
    [`st:eth:0x${hex.slice(0, 100)}`, /expected 66 bytes/],
    ['st:eth', /looks like st:eth:0x/],
    [`st::${META}`, /looks like st:eth:0x/],
    [`st:eth:${META}:x`, /looks like st:eth:0x/],
    [`0x${hex.slice(0, 64)}zz${hex.slice(66)}`, /Not a stealth meta-address/],
  ];
  for (const [s, re] of cases) assert.throws(() => parseMetaAddress(s), re, s.slice(0, 20));
});

test('both keys must be compressed (02 or 03) and on the curve', () => {
  const hex = META.slice(2);
  const view = hex.slice(66);
  // uncompressed-style prefix 04 on a 33-byte key
  assert.throws(() => parseMetaAddress(`0x04${hex.slice(2, 66)}${view}`), /spending key of this meta-address is not a compressed public key/);
  assert.throws(() => parseMetaAddress(`0x${hex.slice(0, 66)}04${view.slice(2)}`), /viewing key of this meta-address is not a compressed public key/);
  // an x coordinate with no point on the curve
  let x = 5n;
  for (; ; x++) {
    try {
      secp256k1.ProjectivePoint.fromHex(`02${x.toString(16).padStart(64, '0')}`);
    } catch {
      break;
    }
  }
  const bad = `02${x.toString(16).padStart(64, '0')}`;
  assert.throws(() => parseMetaAddress(`0x${hex.slice(0, 66)}${bad}`), /not on the curve/);
  assert.throws(() => parseMetaAddress(`0x${bad}${view}`), /not on the curve/);
  // all zero
  assert.throws(() => parseMetaAddress(`0x${'00'.repeat(66)}`), /not a compressed public key/);
});

test('generateStealthAddress refuses a malformed key pair however it was built', () => {
  assert.throws(() => generateStealthAddress({ spendingPublicKey: SPEND, viewingPublicKey: '0x' as Hex }), /viewing key/);
  const uncompressed = bytesToHex(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), false));
  assert.throws(() => generateStealthAddress({ spendingPublicKey: uncompressed, viewingPublicKey: keys.viewingPublicKey }), /spending key/);
});

test('Send stops before any network call or payment', async () => {
  await assert.rejects(resolveRecipient(SPEND, noNetwork, 'http://rpc.invalid'), /too short: it holds one key/);
  await assert.rejects(resolveRecipient(`st:eth:${SPEND}`, noNetwork, 'http://rpc.invalid'), /too short/);
  await assert.rejects(resolveRecipient(`0x${META.slice(2, 130)}`, noNetwork, 'http://rpc.invalid'), /expected 66 bytes/);
  const r = await resolveRecipient(`st:eth:${META}`, noNetwork, 'http://rpc.invalid');
  assert.equal(r.via, 'meta-address');
});
