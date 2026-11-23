import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount, privateKeyToAddress, generatePrivateKey } from 'viem/accounts';
import {
  generateStealthAddress as sdkGenerate,
  computeStealthKey as sdkComputeKey,
  checkStealthAddress as sdkCheck,
  generateKeysFromSignature as sdkKeys,
  buildMetadataForETH,
} from '@scopelift/stealth-address-sdk';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  KEY_MESSAGE_V1,
  keysFromSignature,
  metaAddressOf,
  parseMetaAddress,
  generateStealthAddress,
  checkAnnouncement,
  stealthPrivateKey,
  metadataForETH,
  parseMetadata,
} from '../src/lib/stealth';

const N = secp256k1.CURVE.n;
const label = (s: string) => `0x${(BigInt(keccak256(toBytes(s))) % N).toString(16).padStart(64, '0')}` as Hex;

test('worked example from the docs reproduces exactly', () => {
  const spend = label('ephemeral demo key: spend');
  const view = label('ephemeral demo key: view');
  const eph = label('ephemeral demo key: payment 1');
  const pub = (k: Hex) => `0x${Buffer.from(secp256k1.getPublicKey(k.slice(2), true)).toString('hex')}` as Hex;
  const meta = parseMetaAddress(metaAddressOf({ spendingPublicKey: pub(spend), viewingPublicKey: pub(view) }));
  const g = generateStealthAddress(meta, eph);
  assert.equal(g.stealthAddress, '0xF236126F35184De906A7Cdeb00432a682F8352F4');
  assert.equal(g.viewTag, 0xc1);
  const p = stealthPrivateKey(spend, view, g.ephemeralPublicKey);
  assert.equal(privateKeyToAddress(p), g.stealthAddress);
});

test('keys from a signature match the ScopeLift SDK', async () => {
  for (let i = 0; i < 20; i++) {
    const acct = privateKeyToAccount(generatePrivateKey());
    const sig = await acct.signMessage({ message: KEY_MESSAGE_V1 });
    const ours = keysFromSignature(sig);
    const theirs = sdkKeys(sig);
    assert.equal(ours.spendingPrivateKey, theirs.spendingPrivateKey);
    assert.equal(ours.viewingPrivateKey, theirs.viewingPrivateKey);
    assert.equal(ours.spendingPublicKey, theirs.spendingPublicKey);
    assert.equal(ours.viewingPublicKey, theirs.viewingPublicKey);
  }
});

test('signing is deterministic for a local key (RFC 6979)', async () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  assert.equal(await acct.signMessage({ message: KEY_MESSAGE_V1 }), await acct.signMessage({ message: KEY_MESSAGE_V1 }));
});

test('SDK sender -> our receiver, and our sender -> SDK receiver, 50 random payments each', async () => {
  for (let i = 0; i < 50; i++) {
    const acct = privateKeyToAccount(generatePrivateKey());
    const keys = keysFromSignature(await acct.signMessage({ message: KEY_MESSAGE_V1 }));
    const meta = metaAddressOf(keys);

    // SDK sends, we find and spend
    const s = sdkGenerate({ stealthMetaAddressURI: `st:eth:${meta}` });
    const found = checkAnnouncement(keys, {
      ephemeralPublicKey: s.ephemeralPublicKey,
      viewTag: parseInt(s.viewTag.slice(2), 16),
      stealthAddress: s.stealthAddress,
    });
    assert.equal(found?.toLowerCase(), s.stealthAddress.toLowerCase());
    const p = stealthPrivateKey(keys.spendingPrivateKey, keys.viewingPrivateKey, s.ephemeralPublicKey);
    assert.equal(privateKeyToAddress(p).toLowerCase(), s.stealthAddress.toLowerCase());

    // we send, SDK finds and spends
    const o = generateStealthAddress(parseMetaAddress(`st:eth:${meta}`));
    const ok = sdkCheck({
      ephemeralPublicKey: o.ephemeralPublicKey,
      schemeId: 1,
      spendingPublicKey: keys.spendingPublicKey,
      userStealthAddress: o.stealthAddress,
      viewingPrivateKey: keys.viewingPrivateKey,
      viewTag: `0x${o.viewTag.toString(16).padStart(2, '0')}`,
    });
    assert.equal(ok, true);
    const sk = sdkComputeKey({
      ephemeralPublicKey: o.ephemeralPublicKey,
      schemeId: 1,
      spendingPrivateKey: keys.spendingPrivateKey,
      viewingPrivateKey: keys.viewingPrivateKey,
    });
    assert.equal(privateKeyToAddress(sk as Hex).toLowerCase(), o.stealthAddress.toLowerCase());
  }
});

test('someone else\'s payment never matches', async () => {
  const a = keysFromSignature(await privateKeyToAccount(generatePrivateKey()).signMessage({ message: KEY_MESSAGE_V1 }));
  const b = keysFromSignature(await privateKeyToAccount(generatePrivateKey()).signMessage({ message: KEY_MESSAGE_V1 }));
  let tagHits = 0;
  for (let i = 0; i < 200; i++) {
    const g = generateStealthAddress(parseMetaAddress(metaAddressOf(b)));
    assert.equal(checkAnnouncement(a, { ...g }), null);
    if (checkAnnouncement({ ...a }, { ...g, stealthAddress: g.stealthAddress }) !== null) tagHits++;
  }
  assert.equal(tagHits, 0);
});

test('ETH metadata matches the SDK byte for byte and parses back', () => {
  for (const [tag, amt] of [
    [0x00, 0n],
    [0xc1, 10n ** 18n],
    [0xff, 123456789012345678901234567890n],
  ] as const) {
    const ours = metadataForETH(tag, amt);
    const theirs = buildMetadataForETH({ viewTag: `0x${tag.toString(16).padStart(2, '0')}`, amount: amt });
    assert.equal(ours.toLowerCase(), theirs.toLowerCase());
    const p = parseMetadata(ours);
    assert.equal(p.viewTag, tag);
    assert.equal(p.amount, amt);
    assert.equal(p.isETH, true);
  }
});

test('meta-address parsing rejects garbage', () => {
  assert.throws(() => parseMetaAddress('st:eth:0x1234'));
  assert.throws(() => parseMetaAddress('0x' + '00'.repeat(66)));
  assert.throws(() => parseMetaAddress('st:eth'));
});
