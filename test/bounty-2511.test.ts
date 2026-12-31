// 0.2.20 (bug bounty sweep 25 Nov 2026). One block per report; mocked chain, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import {
  H1_REGISTERED,
  H1_REGISTRY_UNREAD,
  H2_ANNOUNCER,
  H2_VIA_CONTRACT,
  H5_REGISTRY_UNREAD,
  destinationsFromHistory,
  isUnspendable,
  l1Of,
  recheck,
  withdrawChecks,
  type GuardInput,
} from '../src/lib/guards';
import {
  FUNDING_GAP,
  OLD_RANGE_CALLS,
  bundledGasSenders,
  gasSenders,
  readFunding,
  type Funding,
  type FundLog,
  type FundingReader,
} from '../src/lib/funding';
import * as io from '../src/lib/io';
import { ScanMemory, collectorInput } from '../src/lib/collector';
import { announcerAbi } from '../src/lib/abi';
import type { Net } from '../src/lib/chains';
import { scan } from '../src/lib/scan';
import { generateStealthAddress, keysFromSignature, metaAddressOf, metadataForETH, parseMetaAddress } from '../src/lib/stealth';
import { ANN, META, PAY, PAYER, announcementLog, receipt, type Sent } from './send-mocks';

const KEY = '0x1111111111111111111111111111111111111111' as Hex; // the key wallet
const DEST = '0x2222222222222222222222222222222222222222' as Hex;
const SA = '0x3333333333333333333333333333333333333333' as Hex; // the payment being withdrawn
const P = '0x4444444444444444444444444444444444444444' as Hex; // its payer
const GAS = '0x5555555555555555555555555555555555555555' as Hex;
const REG = '0x6666666666666666666666666666666666666666' as Hex; // a registrant of your meta-address
const TOKEN = '0x7777777777777777777777777777777777777777' as Hex;
const S2 = '0x8888888888888888888888888888888888888888' as Hex; // another payment address of yours
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const topic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}` as Hex;
const word = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}` as Hex;
const low = (a: string) => a.toLowerCase() as Hex;

const base = (over: Partial<GuardInput> = {}): GuardInput => ({
  destination: DEST,
  stealthAddress: SA,
  walletAddress: KEY,
  registrants: [REG],
  payers: [P],
  payerKnown: true,
  ownStealthAddresses: [SA],
  usedDestinations: [],
  historyComplete: true,
  isToken: false,
  hasGas: true,
  now: 0,
  ...over,
});
const tok = { isToken: true, hasGas: true, token: { hasCode: true, standardTransfer: true }, tokenAddress: TOKEN };
const check = (id: string, g: GuardInput) => withdrawChecks(g).find((c) => c.id === id)!;

// ------------------------------------------------------------------ 1a21052f71f3f846: H1 and a failed registry lookup

test('1a21052f71f3f846: H1 blocks when the registry lookup for the destination failed, even with the registrant list read', () => {
  const c = check('H1', base({ registered: { [low(DEST)]: null } }));
  assert.equal(c.level, 'block');
  assert.equal(c.text, H1_REGISTRY_UNREAD);
  // the failed lookup of its L2 alias twin counts the same
  assert.equal(check('H1', base({ registered: { [low(DEST)]: false, [low(l1Of(DEST))]: null } })).text, H1_REGISTRY_UNREAD);
  // controls: read and unregistered passes, registered blocks, the list unread blocks as before
  assert.equal(check('H1', base({ registered: { [low(DEST)]: false, [low(l1Of(DEST))]: false } })).level, 'ok');
  assert.equal(check('H1', base({ registered: { [low(DEST)]: true } })).text, H1_REGISTERED);
  assert.equal(check('H1', base({ registrants: null })).text, H1_REGISTRY_UNREAD);
});

// ------------------------------------------------------------------ 1a21131b41ebbf62: H5 and a failed lookup for the gas sender

test('1a21131b41ebbf62: H5 blocks when the registry lookup for a gas sender failed, even with the registrant list read', () => {
  const c = check('H5', base({ ...tok, gasFrom: [GAS], registered: { [low(GAS)]: null } }));
  assert.equal(c.level, 'block');
  assert.equal(c.text, H5_REGISTRY_UNREAD);
  // controls: proved unregistered passes; registered blocks as a linked wallet
  assert.equal(check('H5', base({ ...tok, gasFrom: [GAS], registered: { [low(GAS)]: false, [low(l1Of(GAS))]: false } })).level, 'ok');
  assert.equal(check('H5', base({ ...tok, gasFrom: [GAS], registered: { [low(GAS)]: true } })).level, 'block');
});

// ------------------------------------------------------------------ 1a211b278530f70e: token and gas in one transaction

const fundingOf = (eth: { tx: Hex; from: Hex; txFrom: Hex }[], tokens: { tx: Hex; from: Hex; txFrom: Hex }[]): Funding => ({
  eth: eth.map((e) => ({ ...e, value: 1n, blockNumber: 10n, direct: e.from === e.txFrom })),
  tokens: tokens.map((t) => ({ ...t, token: TOKEN, logIndex: 0, blockNumber: 10n, value: 5n, kind: 'erc20', standard: true })),
  held: [{ token: TOKEN, balance: 5n, fromLog: true }],
  balance: 1n,
  nonce: 0,
  payers: [],
  announcers: [],
  payersKnown: true,
  gap: null,
  viaContract: false,
  assetsRead: true,
});

test('1a211b278530f70e: the key wallet sends a token and its gas in one transaction: H5 blocks (it read an empty gas list as ok)', () => {
  const f = fundingOf([{ tx: h(1), from: KEY, txFrom: KEY }], [{ tx: h(1), from: KEY, txFrom: KEY }]);
  assert.deepEqual(gasSenders(f), [], 'the payment itself, not held against its payer');
  assert.deepEqual(bundledGasSenders(f), [low(KEY)]);
  const c = check('H5', base({ ...tok, payers: [KEY], gasFrom: gasSenders(f), gasBundled: bundledGasSenders(f) }));
  assert.equal(c.level, 'block');
  assert.match(c.text, /linked wallet \(your key wallet\)/);
  // a registrant of your meta-address the same way
  const r = fundingOf([{ tx: h(2), from: REG, txFrom: REG }], [{ tx: h(2), from: REG, txFrom: REG }]);
  assert.match(check('H5', base({ ...tok, gasFrom: gasSenders(r), gasBundled: bundledGasSenders(r) })).text, /a wallet that published your meta-address/);
  // control: an unrelated payer that sends a token with its gas tip still passes
  const ok = fundingOf([{ tx: h(3), from: P, txFrom: P }], [{ tx: h(3), from: P, txFrom: P }]);
  assert.equal(check('H5', base({ ...tok, gasFrom: gasSenders(ok), gasBundled: bundledGasSenders(ok) })).level, 'ok');
});

// ------------------------------------------------------------------ 1a211c06c9b7ed9a: ETH through a contract, explorer path

const S = '0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a' as Hex;
const ROUTER = '0xabababababababababababababababababababab' as Hex;
const ETH_IN = 1_000n;

function ethReader(o: { internal: boolean; code: (a: string) => string; callValue?: bigint }): FundingReader {
  const txs: Record<string, { from: Hex; to: Hex | null; value: bigint }> = {
    [h(10)]: o.internal ? { from: P, to: ROUTER, value: o.callValue ?? ETH_IN } : { from: P, to: S, value: ETH_IN },
    [h(11)]: { from: P, to: null, value: 0n },
  };
  return {
    head: async () => 1_000n,
    balance: async () => ETH_IN,
    nonce: async () => 0,
    getLogs: async () => [],
    tx: async (hash) => (txs[hash] ? { ...txs[hash], blockNumber: 100n, nonce: 0 } : null),
    succeeded: async (hash) => (txs[hash] ? true : null),
    blockTxs: async () => [],
    tokenBalance: async () => 0n,
    explorer: async () => [{ tx: h(10), from: o.internal ? ROUTER : P, value: ETH_IN, internal: o.internal }],
    code: async (a) => o.code(a),
  };
}
const fundS = async (r: FundingReader) =>
  (await readFunding(r, [{ address: S, announcements: [{ txHash: h(11), caller: P, blockNumber: 100n }] }], { startBlock: 0n }))[low(S)];

test('1a211c06c9b7ed9a: ETH a contract forwarded is code-checked like a token: H2 blocks even when the call brought the same ETH', async () => {
  const f = await fundS(ethReader({ internal: true, code: (a) => (low(a) === low(ROUTER) ? '0x6080' : '0x') }));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, true);
  const c = check('H2', base({ payers: f.payers, payerViaContract: f.viaContract }));
  assert.equal(c.level, 'block');
  assert.equal(c.text, H2_VIA_CONTRACT);
  // code that cannot be read counts as code (fail closed)
  assert.equal((await fundS(ethReader({ internal: true, code: () => { throw new Error('down'); } }))).viaContract, true);
});

test('1a211c06c9b7ed9a control: ETH its own sender signed is not flagged, even when that account has code (EIP-7702)', async () => {
  const f = await fundS(ethReader({ internal: false, code: () => '0xef0100' + '00'.repeat(20) }));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(f.viaContract, false);
  assert.equal(check('H2', base({ payers: f.payers, payerViaContract: f.viaContract })).level, 'ok');
});

// ------------------------------------------------------------------ 1a20b22614b7237f: Finish in the propagation window

const g = generateStealthAddress(META);
const AMOUNT = 10n ** 15n;
const sent: Sent = { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: metadataForETH(g.viewTag, AMOUNT) };
const record = { ...sent, announceTx: ANN, amountWei: AMOUNT.toString(), caller: PAYER };
const announced = { [ANN]: receipt(ANN, 'success', [announcementLog(sent)]) };
const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

/** The payer's chain as this page's RPC sees it: nonces, the one-time address, receipts and transactions it knows. */
function finishChain(o: { latest: number; pending: number; stealthBalance?: bigint; txs?: Record<string, unknown> }) {
  return {
    chain: mainnet,
    getTransactionCount: async ({ address, blockTag }: { address: string; blockTag?: string }) =>
      low(address) === low(sent.stealthAddress) ? 0 : blockTag === 'pending' ? o.pending : o.latest,
    getBalance: async () => o.stealthBalance ?? 0n,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const r = (announced as Record<string, unknown>)[hash];
      if (!r) throw new TransactionReceiptNotFoundError({ hash });
      return r;
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const t = o.txs?.[hash];
      if (!t) throw new TransactionNotFoundError({ hash });
      return t;
    },
    // the first payment was broadcast and never shows here: its wait does not end
    waitForTransactionReceipt: () => new Promise(() => {}),
  } as unknown as PublicClient;
}
function payWallet(o: { reject?: boolean } = {}) {
  const pays: Hex[] = [];
  const wallet = {
    chain: mainnet,
    sendTransaction: async (t: { to: Hex }) => {
      if (o.reject) throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
      pays.push(t.to);
      return PAY;
    },
  } as unknown as WalletClient;
  return { wallet, pays };
}
const why = (c: io.FinishCheck) => (c.offer ? 'offer' : c.why);

test('1a20b22614b7237f: a payment broadcast but not visible yet (pending equals latest): Finish waits for its nonce', async () => {
  const ledger = io.sentLedger(memStore());
  const p = { ...record, sendingAt: Date.now(), sendNonce: 7 };
  const chain = finishChain({ latest: 7, pending: 7 });
  assert.equal(why(await io.checkFinish(chain, p, PAYER, ledger)), 'sending');
  const { wallet, pays } = payWallet();
  await assert.rejects(io.finishPayment(wallet, chain, PAYER, p, () => {}, undefined, ledger));
  assert.equal(pays.length, 0, 'no second payment');
  // the account's transaction with that nonce is mined and nothing reached the one-time address: Finish is offered
  assert.equal(why(await io.checkFinish(finishChain({ latest: 8, pending: 8 }), p, PAYER, ledger)), 'offer');
  // and it reached it: paid
  assert.equal(why(await io.checkFinish(finishChain({ latest: 8, pending: 8, stealthBalance: AMOUNT }), p, PAYER, ledger)), 'funded');
});

test('1a20b22614b7237f: another tab (or this page before a reload) asked its wallet: a copy of the record that does not know still refuses', async () => {
  const ledger = io.sentLedger(memStore());
  // tab A pays; the wallet returns the hash and the payment never shows on this RPC
  const a = payWallet();
  void io.finishPayment(a.wallet, finishChain({ latest: 3, pending: 3 }), PAYER, record, () => {}, undefined, ledger);
  for (let i = 0; i < 50 && a.pays.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(a.pays.length, 1);
  // tab B still holds the record as it was before: nothing sent, no hash
  const b = payWallet();
  const chain = finishChain({ latest: 3, pending: 3 });
  assert.equal(why(await io.checkFinish(chain, record, PAYER, ledger)), 'unseen');
  await assert.rejects(io.finishPayment(b.wallet, chain, PAYER, record, () => {}, undefined, ledger));
  assert.equal(b.pays.length, 0, 'no second payment from the other tab');
});

test('1a20b22614b7237f: a payment refused in the wallet leaves nothing in flight; a 0.2.19 record without a nonce waits 30 minutes', async () => {
  const ledger = io.sentLedger(memStore());
  const r = payWallet({ reject: true });
  await assert.rejects(io.finishPayment(r.wallet, finishChain({ latest: 3, pending: 3 }), PAYER, record, () => {}, undefined, ledger));
  assert.equal(ledger.get(1, record.stealthAddress), null, 'refused: the request is cleared');
  assert.equal(why(await io.checkFinish(finishChain({ latest: 3, pending: 3 }), record, PAYER, ledger)), 'offer');
  // a record saved by 0.2.19 (asked, no hash, no nonce)
  const old = { ...record, sendingAt: 1_000_000 };
  assert.equal(why(await io.checkFinish(finishChain({ latest: 3, pending: 3 }), old, PAYER, ledger, () => 1_000_000 + 60_000)), 'sending');
  assert.equal(why(await io.checkFinish(finishChain({ latest: 3, pending: 3 }), old, PAYER, ledger, () => 1_000_000 + io.FINISH_SETTLE_MS + 1)), 'offer');
});

// ------------------------------------------------------------------ 1a1fcf7ab8a372a8 / 1a1fd42381936fa4: registry read again before signing

test('1a1fcf7ab8a372a8: a wallet that registers after the destination was checked is caught right before signing', async () => {
  const registered = new Set<string>();
  const client = {
    readContract: async ({ args }: { args: [string, bigint] }) => (registered.has(low(args[0])) && args[1] === 1n ? metaAddressOf(keysFromSignature(`0x${'11'.repeat(32)}${'22'.repeat(32)}1b`)) : '0x'),
  } as unknown as PublicClient;
  const B = '0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0' as Hex;
  const shownReg = await io.registryNow(client, [B], l1Of);
  const shown = withdrawChecks(base({ destination: B, registered: shownReg }));
  assert.equal(shown.find((c) => c.id === 'H1')!.level, 'ok');
  registered.add(low(B)); // B publishes the meta-address while the tab stays open
  const fresh = withdrawChecks(base({ destination: B, registered: { ...shownReg, ...(await io.registryNow(client, [B], l1Of)) } }));
  assert.equal(fresh.find((c) => c.id === 'H1')!.text, H1_REGISTERED);
  assert.match(recheck(shown, fresh) ?? '', /^Stopped before signing, nothing was sent\. H1:/);
  // a read that fails at signing time is not replaced by the older answer
  const down = { readContract: async () => { throw new Error('rate limited'); } } as unknown as PublicClient;
  const m = await io.registryNow(down, [B], l1Of);
  assert.equal(m[low(B)], null);
  assert.equal(withdrawChecks(base({ destination: B, registered: { ...shownReg, ...m } })).find((c) => c.id === 'H1')!.text, H1_REGISTRY_UNREAD);
});

// ------------------------------------------------------------------ 1a20351b9bfc3d41: system contracts and L2 aliases

test('1a20351b9bfc3d41: the EIP-4788 and EIP-2935 contracts and the L2 alias of an unspendable address are blocked', () => {
  const BEACON = '0x000F3df6D732807Ef1319fB7B8bB8522d0Beac02';
  const HISTORY = '0x0000F90827F1C53a10cb7A02335B175320002935';
  for (const [d, name] of [
    [BEACON, /EIP-4788 beacon roots/],
    [HISTORY, /EIP-2935 block hash history/],
    [BEACON.toUpperCase().replace('0X', '0x'), /EIP-4788/],
    ['0x1111000000000000000000000000000000001111', /L2 alias of the zero address/],
    ['0x1111000000000000000000000000000000001112', /L2 alias of the precompile 0x…01/],
  ] as const) {
    const c = withdrawChecks(base({ destination: d }));
    assert.equal(c.length, 1, d);
    assert.equal(c[0].id, 'burn');
    assert.match(c[0].text, name);
    assert.equal(isUnspendable(d), true, d);
  }
  // control: an ordinary address and the alias of an ordinary address
  assert.equal(isUnspendable(DEST), false);
  assert.equal(isUnspendable('0x1111000000000000000000000000000000002222'), false);
  assert.equal(check('H1', base()).level, 'ok');
});

// ------------------------------------------------------------------ 1a1e5a6d77169d36: H3 across networks

test('1a1e5a6d77169d36: your payment address on another network scanned in this tab is no "unused" destination', () => {
  const mem = new ScanMemory();
  const meta = '0xmeta';
  const SB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex; // your payment address on Base
  const D = '0xdddddddddddddddddddddddddddddddddddddddd' as Hex; // where a Base payment was withdrawn in this tab
  const h3 = (dest: Hex) => {
    const x = collectorInput(mem, meta, 'mainnet', SA, [SA], []);
    return check('H3', base({ destination: dest, ownStealthAddresses: x.own, usedDestinations: x.used }));
  };
  assert.equal(h3(SB).level, 'ok', 'before: Base not scanned in this tab');
  mem.remember(meta, 'base', [SB], []);
  assert.equal(h3(SB).level, 'warn');
  assert.match(h3(SB).text, /another of your stealth addresses/);
  mem.withdrawal(meta, 'base', { from: SB, to: D });
  assert.match(h3(D).text, /already sent another payment/);
  mem.clear();
  assert.equal(h3(SB).level, 'ok', 'forgotten with the keys');
});

// ------------------------------------------------------------------ 1a1e90edba6e0468: three false positives

test('1a1e90edba6e0468 (1): a retry by the same payment to the same place does not warn; another payment going there still does', () => {
  // SA sent to DEST once (it failed on chain, but it is public), then the user retries
  const history = [{ from: SA, to: DEST }];
  const same = collectorInput(new ScanMemory(), 'm', 'mainnet', SA, [SA, S2], history);
  assert.equal(check('H3', base({ ownStealthAddresses: same.own, usedDestinations: same.used })).level, 'ok');
  const other = collectorInput(new ScanMemory(), 'm', 'mainnet', S2, [SA, S2], history);
  assert.equal(check('H3', base({ stealthAddress: S2, ownStealthAddresses: other.own, usedDestinations: other.used })).level, 'warn');
  assert.deepEqual(destinationsFromHistory([SA, S2], history), [low(DEST)], 'without `except`: unchanged');
});

test('1a1e90edba6e0468 (2): a registered destination still blocks, without claiming it published your meta-address', () => {
  const c = check('H1', base({ registered: { [low(DEST)]: true } }));
  assert.equal(c.level, 'block');
  assert.doesNotMatch(c.text, /published yours/);
  assert.match(c.text, /cannot tell whose wallet it is/);
});

test('1a1e90edba6e0468 (3): an address that only announced the payment blocks as an announcer, not as a payer', async () => {
  const RELAYER = '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' as Hex;
  const r: FundingReader = {
    ...ethReader({ internal: false, code: () => '0x' }),
    tx: async (hash) =>
      hash === h(10) ? { from: P, to: S, value: ETH_IN, blockNumber: 100n, nonce: 0 } : hash === h(11) ? { from: RELAYER, to: null, value: 0n, blockNumber: 100n, nonce: 0 } : null,
  };
  const f = (await readFunding(r, [{ address: S, announcements: [{ txHash: h(11), caller: RELAYER, blockNumber: 100n }] }], { startBlock: 0n }))[low(S)];
  assert.deepEqual(f.announcers, [low(RELAYER)]);
  const g2 = (d: Hex) => check('H2', base({ destination: d, payers: f.payers, announcers: f.announcers }));
  assert.equal(g2(RELAYER).level, 'block');
  assert.equal(g2(RELAYER).text, H2_ANNOUNCER);
  assert.equal(g2(P).text, 'H2: this address paid you. Sending the payment back links both ends.');
  // an announcer passed only as `announcers` still blocks
  assert.equal(check('H2', base({ destination: RELAYER, payers: [P], announcers: [RELAYER] })).level, 'block');
});

// ------------------------------------------------------------------ 1a1e90dffe8a3e50: duplicate of the 0.2.19 fix (#55)

test('1a1e90dffe8a3e50 (duplicate, fixed in 0.2.19): a token a payment contract sent on a relayed transaction blocks H2', async () => {
  const PAYCONTRACT = '0xc07f54984abda1ef76dab6f602270b76a04e916d' as Hex;
  const RELAYER = '0x956b5551affb98fe7e726ed32f5a038cc5669a03' as Hex;
  const FUNDER = '0x2dceb6ba8c8ed7defbd1da891889e449f8b44e00' as Hex; // signed the authorization only
  const log: FundLog = { address: TOKEN, topics: [TRANSFER, topic(PAYCONTRACT), topic(S)], data: word(950_000n), blockNumber: 100n, transactionHash: h(20), logIndex: 3 };
  const r: FundingReader = {
    head: async () => 1_000n,
    balance: async () => 0n,
    nonce: async () => 0,
    getLogs: async (q) => (q.topics[0] === TRANSFER ? [log] : []),
    tx: async (hash) => (hash === h(20) ? { from: RELAYER, to: PAYCONTRACT, value: 0n, blockNumber: 100n, nonce: 0 } : { from: PAYCONTRACT, to: null, value: 0n, blockNumber: 100n, nonce: 0 }),
    succeeded: async () => true,
    blockTxs: async () => [],
    tokenBalance: async () => 950_000n,
    code: async (a) => (low(a) === PAYCONTRACT ? '0x6080' : '0x'),
  };
  const f = (await readFunding(r, [{ address: S, announcements: [{ txHash: h(21), caller: PAYCONTRACT, blockNumber: 100n }] }], { startBlock: 0n }))[low(S)];
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.ok(!f.payers.includes(FUNDER), 'the funder is on no log this app reads');
  assert.equal(f.viaContract, true);
  const c = check('H2', base({ destination: FUNDER, payers: f.payers, payerViaContract: f.viaContract }));
  assert.equal(c.level, 'block');
  assert.equal(c.text, H2_VIA_CONTRACT);
});

// ------------------------------------------------------------------ 1a1e64a44fade3cb: Blockscout's log index behind its block list

test('1a1e64a44fade3cb: an announcement above Blockscout\'s newest log but below its block head is read from the node', async () => {
  const keys = keysFromSignature(await privateKeyToAccount(generatePrivateKey()).signMessage({ message: 'bounty 2511' }));
  const meta = parseMetaAddress(metaAddressOf(keys));
  const head = 1_000_000n;
  const bsHead = head - 1n; // the block list is current
  const logHead = head - 2_300n; // the log index stalled about 7 hours back
  const mk = (block: bigint, i: number) => {
    const a = generateStealthAddress(meta);
    return { block, tx: h(100 + i), stealthAddress: a.stealthAddress, ephemeralPubKey: a.ephemeralPublicKey, metadata: metadataForETH(a.viewTag, 1n) };
  };
  const anns = [mk(head - 1_000n, 1), mk(logHead - 50n, 2)]; // the first is in the blind spot
  const net: Net = { key: 'mainnet', label: 't', chain: { id: 1 } as Net['chain'], rpc: 'http://rpc.invalid', blockscout: 'http://bs.invalid/api/v2', explorer: '', announcerStartBlock: 900_000n };
  const client = {
    getBlockNumber: async () => head,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      anns
        .filter((a) => a.block >= fromBlock && a.block <= toBlock)
        .map((a) => ({
          args: { schemeId: 1n, stealthAddress: a.stealthAddress, caller: P, ephemeralPubKey: a.ephemeralPubKey, metadata: a.metadata },
          transactionHash: a.tx,
          blockNumber: a.block,
        })),
  } as unknown as PublicClient;
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/blocks?type=block')) return new Response(JSON.stringify({ items: [{ height: Number(bsHead) }] }));
    if (url.includes('/logs')) {
      const items = anns
        .filter((a) => a.block <= logHead)
        .map((a) => ({
          topics: encodeEventTopics({ abi: announcerAbi, eventName: 'Announcement', args: { schemeId: 1n, stealthAddress: a.stealthAddress, caller: P } }),
          data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [a.ephemeralPubKey, a.metadata]),
          transaction_hash: a.tx,
          block_number: Number(a.block),
        }));
      return new Response(JSON.stringify({ items, next_page_params: null }));
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const found = await scan(net, client, keys, null, 'blockscout', () => {});
    assert.equal(found.length, 2, 'both payments found');
    assert.ok(found.some((f) => f.txHash === h(101)), 'the one in the blind spot too');
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

// ------------------------------------------------------------------ 1a1ed56321f48f42: the older token history on Arbitrum

function narrowNode(o: { head: bigint; cap: bigint; early?: FundLog }) {
  const stats = { calls: 0, active: 0, maxActive: 0 };
  const r: FundingReader = {
    head: async () => o.head,
    balance: async () => ETH_IN,
    nonce: async () => 0,
    getLogs: async (q) => {
      stats.calls++;
      stats.active++;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      await new Promise((res) => setTimeout(res, 0));
      stats.active--;
      if (q.toBlock - q.fromBlock + 1n > o.cap) throw new Error('only 30000 are allowed for this request');
      const l = o.early;
      return l && q.topics[0] === TRANSFER && BigInt(l.blockNumber as bigint) >= q.fromBlock && BigInt(l.blockNumber as bigint) <= q.toBlock ? [l] : [];
    },
    tx: async (hash) =>
      hash === h(10) ? { from: P, to: S, value: ETH_IN, blockNumber: o.head - 5n, nonce: 0 } : hash === h(30) ? { from: GAS, to: TOKEN, value: 0n, blockNumber: 10n, nonce: 0 } : { from: P, to: null, value: 0n, blockNumber: o.head - 10n, nonce: 0 },
    succeeded: async () => true,
    blockTxs: async () => [],
    tokenBalance: async () => 0n,
    explorer: async () => [{ tx: h(10), from: P, value: ETH_IN, internal: false }],
    code: async () => '0x',
  };
  return { r, stats };
}
const fundNarrow = (r: FundingReader, head: bigint) =>
  readFunding(r, [{ address: S, announcements: [{ txHash: h(11), caller: P, blockNumber: head - 10n }] }], { startBlock: 0n }).then((x) => x[low(S)]);

test('1a1ed56321f48f42: 300 million blocks at 30,000 per request: stops at once with a clear reason instead of 33,000 requests', async () => {
  const head = 300_000_000n;
  const { r, stats } = narrowNode({ head, cap: 30_000n });
  const f = await fundNarrow(r, head);
  assert.equal(f.gap, 'range');
  assert.equal(f.payersKnown, false);
  assert.ok(stats.calls < 60, `${stats.calls} requests`);
  assert.match(FUNDING_GAP.range, /Set an RPC in Settings/);
  assert.equal(check('H2', base({ payers: f.payers, payerKnown: f.payersKnown })).level, 'block');
});

test('1a1ed56321f48f42 control: an older range within the budget is read in full, a few ranges at a time', async () => {
  const head = 2_000_000n;
  const early: FundLog = { address: TOKEN, topics: [TRANSFER, topic(GAS), topic(S)], data: word(5n), blockNumber: 10n, transactionHash: h(30), logIndex: 0 };
  const { r, stats } = narrowNode({ head, cap: 30_000n, early });
  const f = await fundNarrow(r, head);
  assert.equal(f.gap, null);
  assert.ok(f.payers.includes(low(GAS)), 'the sender of a token long before the announcement is a payer');
  assert.ok(stats.calls < OLD_RANGE_CALLS);
  assert.ok(stats.maxActive > 1 && stats.maxActive <= 6, `at most 6 at a time, saw ${stats.maxActive}`);
});

// ------------------------------------------------------------------ 1a1efbe6b41b5910: the RPC the checks read through

test('1a1efbe6b41b5910: Settings and SECURITY.md say the checks read the chain through the chosen RPC', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /data-testid="rpc-trust"/);
  assert.match(app, /The withdrawal checks H1 to H5 read the chain through this endpoint/);
  const sec = readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(sec, /The withdrawal checks H1 to H5 read the chain through that same endpoint/);
});

// ------------------------------------------------------------------ 1a20cd2999bbbc06: the ETH withdrawal quote on Arbitrum

test('1a20cd2999bbbc06: on Arbitrum the gas is estimated for the amount really sent, with a margin, and never 21,000', async () => {
  const BAL = 10n ** 16n;
  const FEE = 100_000_000n; // 0.1 gwei
  const asked: bigint[] = [];
  const arb = (fail = false) =>
    ({
      chain: { id: 42161 },
      getBalance: async () => BAL,
      estimateFeesPerGas: async () => ({ maxFeePerGas: FEE, maxPriorityFeePerGas: 0n }),
      estimateGas: async ({ value }: { value: bigint }) => {
        if (fail) throw new Error('rpc down');
        asked.push(value);
        return value === 1n ? 600_000n : 640_000n; // the L1 part grows with the transaction's size
      },
    }) as unknown as PublicClient;
  const q = await io.quoteWithdrawETH(arb(), S, DEST);
  assert.equal(asked.length, 2);
  assert.ok(asked[1] > 1n, 'the second estimate is for the real amount');
  assert.equal(q.gas, 640_000n + 160_000n);
  assert.equal(q.value, BAL - q.gas * FEE);
  assert.equal(q.l1Fee, undefined, 'no separate L1 fee on Arbitrum');
  await assert.rejects(io.quoteWithdrawETH(arb(true), S, DEST), /rpc down/);
  // control: elsewhere a failed estimate still falls back to a plain transfer's gas, for an address without code
  const eth = {
    chain: mainnet,
    getCode: async () => undefined,
    getBalance: async () => BAL,
    estimateFeesPerGas: async () => ({ maxFeePerGas: FEE, maxPriorityFeePerGas: 0n }),
    estimateGas: async () => {
      throw new Error('rpc down');
    },
  } as unknown as PublicClient;
  assert.equal((await io.quoteWithdrawETH(eth, S, DEST)).gas, 21_000n);
});
