// D11: the "Stealth payments with viem in 60 lines" guide. The code on the docs page, the download and
// client/examples/stealth-viem.ts must be the same file, at most 60 lines, and interoperate with our client
// and the ScopeLift SDK in both directions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { privateKeyToAddress } from 'viem/accounts';
import { encodeEventTopics, parseAbi, type Hex } from 'viem';
import { checkStealthAddress as sdkCheck, generateStealthAddress as sdkGenerate } from '@scopelift/stealth-address-sdk';
import { newKeys, pay, scan } from '../examples/stealth-viem';
import {
  parseMetaAddress,
  checkAnnouncement,
  stealthPrivateKey,
  generateStealthAddress,
  metadataForETH,
  parseMetadata,
  ETH_TOKEN,
} from '../src/lib/stealth';
import { ANNOUNCER, announcerAbi } from '../src/lib/abi';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, '../examples/stealth-viem.ts');
const MDX = resolve(here, '../../web/content/docs/protocol/stealth-payments-with-viem.mdx');
const DOWNLOAD = resolve(here, '../../web/public/guides/viem/stealth-viem.ts');
const code = readFileSync(SRC, 'utf8');

test('the guide code is at most 60 lines', () => {
  const lines = code.replace(/\n$/, '').split('\n').length;
  assert.ok(lines <= 60, `${lines} lines`);
});

// the website docs live next to the client in the site repo; this check runs only where they are present
test('docs page and download carry exactly the tested code', { skip: !existsSync(MDX) && 'website docs are not in this repo' }, () => {
  const mdx = readFileSync(MDX, 'utf8');
  const m = mdx.match(/```ts title="stealth-viem\.ts"\n([\s\S]*?)```/);
  assert.ok(m, 'code block missing');
  assert.equal(m![1], code);
  assert.equal(readFileSync(DOWNLOAD, 'utf8'), code);
  assert.ok(mdx.includes('href="/guides/viem/stealth-viem.ts"') || mdx.includes('(/guides/viem/stealth-viem.ts)'));
});

// A wallet stand-in that records the two calls pay() makes.
function recordingWallet() {
  const calls: { kind: string; args: any }[] = [];
  const w = {
    writeContract: async (a: any) => (calls.push({ kind: 'write', args: a }), '0x01' as Hex),
    sendTransaction: async (a: any) => (calls.push({ kind: 'send', args: a }), '0x02' as Hex),
  };
  return { calls, w: w as any };
}

test('guide sender -> our client and the SDK find and can spend it (40 payments)', async () => {
  for (let i = 0; i < 40; i++) {
    const keys = newKeys();
    const { calls, w } = recordingWallet();
    const value = BigInt(1 + i) * 10n ** 15n;
    const { to } = await pay(w, keys.meta, value);
    assert.deepEqual(calls.map((c) => c.kind), ['write', 'send'], 'announce first, then pay');
    const ann = calls[0].args;
    assert.equal(ann.address, ANNOUNCER);
    assert.equal(ann.functionName, 'announce');
    const [scheme, stealth, ephPub, metadata] = ann.args as [bigint, Hex, Hex, Hex];
    assert.equal(scheme, 1n);
    assert.equal(stealth, to);
    assert.equal(calls[1].args.to, to);
    assert.equal(calls[1].args.value, value);
    // our client
    const meta = parseMetaAddress(keys.meta);
    const md = parseMetadata(metadata);
    assert.ok(md.isETH);
    assert.equal(md.token!.toLowerCase(), ETH_TOKEN.toLowerCase());
    assert.equal(md.amount, value);
    assert.equal((metadata.length - 2) / 2, 57);
    assert.equal(checkAnnouncement({ viewingPrivateKey: keys.view, spendingPublicKey: meta.spendingPublicKey }, { ephemeralPublicKey: ephPub, viewTag: md.viewTag, stealthAddress: to }), to);
    assert.equal(privateKeyToAddress(stealthPrivateKey(keys.spend, keys.view, ephPub)), to);
    // ScopeLift SDK
    assert.ok(await sdkCheck({ ephemeralPublicKey: ephPub, schemeId: 1 as any, spendingPublicKey: meta.spendingPublicKey, userStealthAddress: to, viewingPrivateKey: keys.view, viewTag: `0x${metadata.slice(2, 4)}` as Hex }));
  }
});

const ev = parseAbi(['event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)']);

// A public client stand-in that serves announcements the way viem decodes them.
function fakeClient(logs: { stealthAddress: Hex; ephemeralPubKey: Hex; metadata: Hex }[]) {
  let asked: any;
  const c = {
    getContractEvents: async (q: any) => {
      asked = q;
      return logs.map((l) => ({ args: { schemeId: 1n, caller: '0x0000000000000000000000000000000000000001', ...l } }));
    },
  };
  return { c: c as any, asked: () => asked };
}

test('guide scan finds exactly our payments among strangers, from our client and the SDK as senders', async () => {
  const keys = newKeys();
  const logs: { stealthAddress: Hex; ephemeralPubKey: Hex; metadata: Hex }[] = [];
  const mine = new Set<string>();
  for (let i = 0; i < 300; i++) {
    const k = i % 50 === 0 ? keys : newKeys(); // 6 ours, 294 strangers
    const g = generateStealthAddress(parseMetaAddress(k.meta));
    logs.push({ stealthAddress: g.stealthAddress, ephemeralPubKey: g.ephemeralPublicKey, metadata: metadataForETH(g.viewTag, 1n) });
    if (k === keys) mine.add(g.stealthAddress);
  }
  for (let i = 0; i < 3; i++) {
    const s = sdkGenerate({ stealthMetaAddressURI: keys.meta });
    logs.push({ stealthAddress: s.stealthAddress, ephemeralPubKey: s.ephemeralPublicKey, metadata: metadataForETH(parseInt(s.viewTag.slice(2), 16), 2n) });
    mine.add(s.stealthAddress);
  }
  logs.push({ stealthAddress: logs[0].stealthAddress, ephemeralPubKey: '0x02deadbeef', metadata: '0x00' }); // garbage
  logs.push({ stealthAddress: logs[0].stealthAddress, ephemeralPubKey: logs[0].ephemeralPubKey, metadata: '0x00' }); // copied, wrong tag
  const { c, asked } = fakeClient(logs);
  const found = await scan(c, keys, 123n);
  assert.equal(asked().address, ANNOUNCER);
  assert.equal(asked().eventName, 'Announcement');
  assert.equal(asked().args.schemeId, 1n);
  assert.equal(asked().fromBlock, 123n);
  assert.deepEqual(new Set(found.map((f) => f.address)), mine);
  assert.equal(found.length, mine.size);
  for (const f of found) assert.equal(privateKeyToAddress(f.privateKey), f.address);
});

test('the event in the guide is the same Announcement event our client reads', () => {
  const t = encodeEventTopics({ abi: ev, eventName: 'Announcement' })[0];
  assert.equal(t, encodeEventTopics({ abi: announcerAbi, eventName: 'Announcement' })[0]);
  assert.ok(code.includes(ANNOUNCER));
});
