import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { keccak256, recoverMessageAddress, toBytes, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ANNOUNCEMENT_TOPIC,
  RECEIPT_ANNOUNCER,
  RECEIPT_SCHEME_TOPIC,
  decodeReceipt,
  encodeReceipt,
  formatEthExact,
  normalizeHandle,
  prettyDate,
  receiptMessage,
  receiptUrl,
  utcDate,
  verifyReceipt,
  type Receipt,
  type ReceiptFields,
} from '../src/lib/receipt-core';
import { blockOrder, confirmPayment, fieldsFor, findPayment, signReceipt, type ReceiptChain } from '../src/lib/receipt';
import { ANNOUNCER } from '../src/lib/abi';
import { NETS } from '../src/lib/chains';
import { generateStealthAddress, keysFromSignature, parseMetaAddress, metaAddressOf, stealthPrivateKey } from '../src/lib/stealth';

const here = dirname(fileURLToPath(import.meta.url));
const PAY_TX = `0x${'ab'.repeat(32)}` as Hex;
const ANN_TX = `0x${'cd'.repeat(32)}` as Hex;
const recover = (message: string, signature: string) => recoverMessageAddress({ message, signature: signature as Hex });

function fields(oneTime: string, over: Partial<ReceiptFields> = {}): ReceiptFields {
  return {
    chainId: 1,
    handle: 'sirius',
    oneTime: oneTime.toLowerCase(),
    amountWei: 1_000_000_000_000_000n,
    date: '2026-10-15',
    paymentTx: PAY_TX,
    announceTx: ANN_TX,
    ...over,
  };
}

/** A node that knows one payment (block 100, 15 Oct 2026 12:00 UTC) and its announcement. */
function fakeNode(oneTime: string, over: { chain?: string; value?: bigint; to?: string; status?: string; ts?: number; annTopic1?: string; annTopic2?: string } = {}) {
  const calls: string[] = [];
  const rpc = async (method: string, params: unknown[]) => {
    calls.push(method);
    if (method === 'eth_chainId') return over.chain ?? '0x1';
    if (method === 'eth_getTransactionByHash')
      return params[0] === PAY_TX
        ? { to: over.to ?? oneTime, value: `0x${(over.value ?? 1_000_000_000_000_000n).toString(16)}`, blockNumber: '0x64' }
        : null;
    if (method === 'eth_getTransactionReceipt') {
      if (params[0] === PAY_TX) return { status: over.status ?? '0x1', logs: [] };
      if (params[0] === ANN_TX)
        return {
          status: '0x1',
          logs: [
            {
              address: RECEIPT_ANNOUNCER,
              topics: [ANNOUNCEMENT_TOPIC, over.annTopic1 ?? `0x${'0'.repeat(63)}1`, over.annTopic2 ?? `0x${'0'.repeat(24)}${oneTime.slice(2).toLowerCase()}`, `0x${'0'.repeat(24)}${'11'.repeat(20)}`],
            },
          ],
        };
      return null;
    }
    if (method === 'eth_getBlockByNumber') return { timestamp: `0x${(over.ts ?? Date.UTC(2026, 9, 15, 12) / 1000).toString(16)}` };
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls };
}

test('receipt: constants match the Announcer and its event', () => {
  assert.equal(RECEIPT_ANNOUNCER, ANNOUNCER.toLowerCase());
  assert.equal(ANNOUNCEMENT_TOPIC, keccak256(toBytes('Announcement(uint256,address,address,bytes,bytes)')));
});

test('receipt: exact ETH amounts, UTC days and handles', () => {
  assert.equal(formatEthExact(1_000_000_000_000_000n), '0.001');
  assert.equal(formatEthExact(10n ** 18n), '1');
  assert.equal(formatEthExact(1_234_500_000_000_000_000n), '1.2345');
  assert.equal(formatEthExact(1n), '0.000000000000000001');
  assert.equal(formatEthExact(0n), '0');
  assert.equal(utcDate(Date.UTC(2026, 9, 15, 23, 59, 59) / 1000), '2026-10-15');
  assert.equal(utcDate(Date.UTC(2026, 9, 16, 0, 0, 0) / 1000), '2026-10-16');
  assert.equal(prettyDate('2026-10-15'), '15 Oct 2026');
  assert.equal(normalizeHandle(' @Sirius_TheMaster '), 'Sirius_TheMaster');
  assert.equal(normalizeHandle('name.eth'), 'name.eth');
  for (const bad of ['', '@', 'two words', 'a'.repeat(41), 'x<script>', 'émoji']) assert.equal(normalizeHandle(bad), null, bad);
});

test('receipt: the signed text is frozen (v1)', () => {
  const m = receiptMessage(fields('0x' + 'aa'.repeat(20)));
  assert.equal(
    m,
    [
      'ephemeral unlinked receipt v1',
      'handle: @sirius',
      'received: 0.001 ETH',
      'on: 2026-10-15 (UTC)',
      `one-time address: 0x${'aa'.repeat(20)}`,
      `payment tx: ${PAY_TX}`,
      `announcement tx: ${ANN_TX}`,
      'chain id: 1',
    ].join('\n'),
  );
});

test('receipt: link round trip, strict decoding, nothing but the receipt in it', async () => {
  const pk = generatePrivateKey();
  const a = privateKeyToAccount(pk).address;
  const r = await signReceipt(pk, fields(a));
  const url = receiptUrl('https://ephemeral.money/', r);
  assert.ok(url.startsWith('https://ephemeral.money/receipt/#v=1&c=1&h=sirius&a=0x'));
  const back = decodeReceipt(new URL(url).hash);
  assert.deepEqual(back, r);
  const enc = encodeReceipt(r);
  for (const [k, v] of [
    ['v', '2'],
    ['c', 'x'],
    ['h', 'two words'],
    ['a', '0x123'],
    ['w', '0'],
    ['w', '-1'],
    ['d', '2026-13-45'],
    ['t', '0x12'],
    ['n', 'zz'],
    ['s', '0x' + '1'.repeat(128)],
  ]) {
    const p = new URLSearchParams(enc);
    p.set(k, v);
    assert.ok('error' in decodeReceipt(p.toString()), `${k}=${v} must be rejected`);
  }
  assert.ok('error' in decodeReceipt(''));
});

test('receipt: a valid receipt passes every check', async () => {
  const pk = generatePrivateKey();
  const a = privateKeyToAccount(pk).address.toLowerCase();
  const r = await signReceipt(pk, fields(a));
  const v = await verifyReceipt(r, { recover, rpc: fakeNode(a).rpc });
  assert.equal(v.ok, true, JSON.stringify(v.checks));
  assert.deepEqual(v.checks.map((c) => c.id), ['sig', 'chain', 'paid', 'date', 'onetime']);
});

test('receipt: a changed handle, amount or date fails the signature, without asking the chain', async () => {
  const pk = generatePrivateKey();
  const a = privateKeyToAccount(pk).address.toLowerCase();
  const r = await signReceipt(pk, fields(a));
  for (const t of [{ handle: 'someoneelse' }, { amountWei: 10n ** 18n }, { date: '2026-10-14' }, { oneTime: '0x' + '22'.repeat(20) }]) {
    const node = fakeNode(a);
    const v = await verifyReceipt({ ...r, ...t } as Receipt, { recover, rpc: node.rpc });
    assert.equal(v.ok, false);
    assert.equal(v.checks.length, 1);
    assert.equal(v.checks[0].id, 'sig');
    assert.deepEqual(node.calls, []);
  }
  // signed by another key
  const other = await signReceipt(generatePrivateKey(), fields(a)).catch((e) => e);
  assert.ok(other instanceof Error, 'a key that is not the one-time address must refuse to sign');
});

test('receipt: the chain must agree on amount, recipient, status, date, announcement and chain id', async () => {
  const pk = generatePrivateKey();
  const a = privateKeyToAccount(pk).address.toLowerCase();
  const r = await signReceipt(pk, fields(a));
  const fail = async (over: Parameters<typeof fakeNode>[1], id: string) => {
    const v = await verifyReceipt(r, { recover, rpc: fakeNode(a, over).rpc });
    assert.equal(v.ok, false, id);
    assert.equal(v.checks.find((c) => c.id === id)?.ok, false, id);
  };
  await fail({ value: 2n }, 'paid');
  await fail({ to: '0x' + '33'.repeat(20) }, 'paid');
  await fail({ status: '0x0' }, 'paid');
  await fail({ ts: Date.UTC(2026, 9, 14, 12) / 1000 }, 'date');
  await fail({ annTopic2: `0x${'0'.repeat(24)}${'44'.repeat(20)}` }, 'onetime');
  await fail({ chain: '0xaa36a7' }, 'chain');
  // another scheme id is not an ERC-5564 scheme 1 one-time address (bug bounty, 5 Nov)
  await fail({ annTopic1: `0x${'0'.repeat(63)}2` }, 'onetime');
  await fail({ annTopic1: `0x${'0'.repeat(64)}` }, 'onetime');
  await fail({ annTopic1: `0x${'f'.repeat(64)}` }, 'onetime');
});

test('receipt: the scheme topic constant is scheme 1, the same in the website copy', () => {
  assert.equal(RECEIPT_SCHEME_TOPIC, `0x${'0'.repeat(63)}1`);
  const web = join(here, '..', '..', 'web', 'lib', 'receipt-core.ts');
  if (existsSync(web)) assert.equal(readFileSync(web, 'utf8'), readFileSync(join(here, '..', 'src', 'lib', 'receipt-core.ts'), 'utf8'));
});

test('receipt: the one-time address key from the stealth keys signs, and the receipt verifies', async () => {
  const keys = keysFromSignature(await privateKeyToAccount(generatePrivateKey()).signMessage({ message: 'k' }));
  const g = generateStealthAddress(parseMetaAddress(metaAddressOf(keys)));
  const pk = stealthPrivateKey(keys.spendingPrivateKey, keys.viewingPrivateKey, g.ephemeralPublicKey);
  const p = { hash: PAY_TX, value: 1_000_000_000_000_000n, blockNumber: 100n, timestamp: Date.UTC(2026, 9, 15, 12) / 1000 };
  const r = await signReceipt(pk, fieldsFor(1, 'sirius', g.stealthAddress, ANN_TX, p));
  assert.equal(r.oneTime, g.stealthAddress.toLowerCase());
  const v = await verifyReceipt(r, { recover, rpc: fakeNode(r.oneTime).rpc });
  assert.equal(v.ok, true, JSON.stringify(v.checks));
});

/** A fake chain: block n holds the given txs; receipts succeed unless listed as failed. */
function fakeChain(blocks: Record<string, { hash: Hex; to: Hex | null; value: bigint }[]>, latest: bigint, failed: Hex[] = []) {
  const seen: bigint[] = [];
  const all = Object.entries(blocks).flatMap(([n, txs]) => txs.map((t) => ({ ...t, blockNumber: BigInt(n) })));
  const c = {
    getBlockNumber: async () => latest,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      seen.push(blockNumber);
      return { timestamp: 1_760_529_600n + blockNumber * 12n, transactions: blocks[String(blockNumber)] ?? [] };
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const t = all.find((x) => x.hash === hash);
      if (!t) throw new Error('not found');
      return t;
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ status: failed.includes(hash) ? 'reverted' : 'success' }),
  } as unknown as ReceiptChain;
  return { c, seen };
}

test('receipt: the payment search reads the nearest blocks first and skips what is not a payment', async () => {
  assert.deepEqual(blockOrder(100n, 104n), [100n, 101n, 102n, 103n, 104n, 99n, 98n]);
  const low = blockOrder(1n, 200n);
  assert.equal(low.length, 14);
  assert.equal(low[low.length - 1], 0n);
  const oneTime = `0x${'5a'.repeat(20)}` as Hex;
  const other = `0x${'6b'.repeat(20)}` as Hex;
  const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
  const { c, seen } = fakeChain(
    {
      '100': [{ hash: h(1), to: other, value: 5n }],
      '101': [
        { hash: h(2), to: oneTime, value: 0n },
        { hash: h(3), to: oneTime, value: 7n },
      ],
    },
    150n,
    [h(3)],
  );
  // h(3) failed, so nothing counts; the search ends after its window
  assert.equal(await findPayment(c, NETS[2], oneTime, 100n, false), null);
  assert.equal(seen.length, 15);
  const ok = fakeChain({ '102': [{ hash: h(4), to: oneTime, value: 9n }] }, 150n);
  const p = await findPayment(ok.c, NETS[2], oneTime, 100n, false);
  assert.equal(p?.hash, h(4));
  assert.equal(p?.value, 9n);
  assert.deepEqual(ok.seen.slice(0, 3), [100n, 101n, 102n]);
  // a pasted hash is confirmed the same way
  assert.equal((await confirmPayment(ok.c, h(4), oneTime))?.blockNumber, 102n);
  assert.equal(await confirmPayment(ok.c, h(4), other), null);
});

test('receipt: client and site share one receipt-core file', () => {
  const site = join(here, '..', '..', 'web', 'lib', 'receipt-core.ts');
  if (!existsSync(site)) return; // client checked out on its own
  assert.equal(readFileSync(site, 'utf8'), readFileSync(join(here, '..', 'src', 'lib', 'receipt-core.ts'), 'utf8'));
});

test('receipt: the site recovers the signer exactly like viem (noble, no viem)', async (t) => {
  const site = join(here, '..', '..', 'web', 'lib', 'receipt.ts');
  if (!existsSync(join(here, '..', '..', 'web', 'node_modules', '@noble', 'curves'))) return t.skip('site dependencies not installed');
  const mod = (await import(pathToFileURL(site).href)) as { recoverPersonal: (m: string, s: string) => string };
  for (let i = 0; i < 5; i++) {
    const pk = generatePrivateKey();
    const a = privateKeyToAccount(pk).address.toLowerCase();
    const r = await signReceipt(pk, fields(a, { handle: `h${i}` }));
    assert.equal(mod.recoverPersonal(receiptMessage(r), r.signature), a);
  }
});
