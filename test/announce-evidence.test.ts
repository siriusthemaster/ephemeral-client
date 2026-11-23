// Bug bounty 26.10 (client 0.2.9-beta): announcements are claims, the chain is the evidence.
// 1. H2 took the payer from the announcement (its transaction sender and caller). When a relayer or anyone else
//    announced, the address that funded the payment was not a payer, and H2 said "not the payer" for it.
// 2. Metadata shorter than 57 bytes carries no asset, so H5 (a token payment with no ETH for gas) and the unknown token
//    warning never fired for such payments; most mainnet announcements are that short.
// 3. A second announcement for the same address replaced the payment row (the scan kept one entry per address).
// 4. A forged later announcement could set the amount and asset shown ("sent 5 ETH" on 0.5 ETH), hide a token
//    payment, set the H2 payer and decide the Receipt button.
// All chain and explorer data below is mocked: no network.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Net } from '../src/lib/chains';
import {
  ASSET_UNKNOWN,
  MULTI_ANNOUNCEMENT,
  blockscoutIncoming,
  claimMatches,
  orderTokens,
  paymentView,
  pickAnnouncement,
  readFunding,
  type ExplorerIn,
  type FundLog,
  type Funding,
  type FundingReader,
  type Hit,
} from '../src/lib/funding';
import { NON_STANDARD_TOKEN, blocking, warnings, withdrawChecks, type GuardInput } from '../src/lib/guards';
import { checkToken, type TokenReader } from '../src/lib/history';
import { scan } from '../src/lib/scan';
import { generateStealthAddress, keysFromSignature, metaAddressOf, metadataForETH, parseMetaAddress, parseMetadata } from '../src/lib/stealth';

const S = '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a' as Hex; // the payment (stealth) address
const PAYER = '0x3333333333333333333333333333333333333333' as Hex; // funded the payment
const RELAYER = '0x7777777777777777777777777777777777777777' as Hex; // called the Announcer for someone else
const ATTACKER = '0xabababababababababababababababababababab' as Hex; // announced the same address again, later
const BUYER = '0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0' as Hex; // signed the transaction that delivered a token
const POOL = '0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0' as Hex; // the contract the token came from
const ROUTER = '0xd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1' as Hex; // a contract that forwarded ETH (internal transfer)
const TOKEN = '0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a' as Hex;
const NFT = '0x8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b' as Hex;
const KEY = '0x2222222222222222222222222222222222222222' as Hex;
const FRESH = '0x6666666666666666666666666666666666666666' as Hex;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const word = (v: bigint | string) => (typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '').toLowerCase()).padStart(64, '0');
const topic = (a: string) => `0x${word(a)}` as Hex;
const low = (a: string) => a.toLowerCase() as Hex;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ------------------------------------------------------------------ a small mocked chain

type Tx = { from: Hex; to: Hex | null; value: bigint; block: bigint; ok?: boolean; nonce?: number; fee?: bigint };
type Chain = {
  head?: bigint;
  balance?: bigint;
  nonce?: number;
  txs?: Record<string, Tx>;
  logs?: FundLog[];
  tokenBalances?: Record<string, bigint>;
  explorer?: ExplorerIn[] | 'down';
  logsDown?: boolean;
  missingTx?: string[]; // transactions the node cannot return
  sent?: Hex[]; // 0.2.11: the transactions the address signed, as the explorer lists them
};

function reader(c: Chain): FundingReader & { asked: string[] } {
  const asked: string[] = [];
  const txs = c.txs ?? {};
  const r: FundingReader & { asked: string[] } = {
    asked,
    head: async () => c.head ?? 1_000n,
    balance: async () => c.balance ?? 0n,
    nonce: async () => c.nonce ?? 0,
    getLogs: async ({ fromBlock, toBlock, topics }) => {
      asked.push(`logs ${fromBlock}-${toBlock}`);
      if (c.logsDown) throw new Error('refused');
      // eth_getLogs topic filters: null = any, a list = any of them, else that value (0.2.10 also asks ERC-1155 logs
      // with topic 0 a list and `to` in topic 3)
      const match = (want: Hex | Hex[] | null | undefined, got: string) =>
        want === null || want === undefined || (Array.isArray(want) ? want.map(low).includes(got as Hex) : low(want) === got);
      return (c.logs ?? []).filter((l) => {
        const b = BigInt(l.blockNumber as bigint);
        const t = (l.topics ?? []).map((x) => low(x ?? ''));
        return b >= fromBlock && b <= toBlock && topics.every((want, i) => match(want, t[i] ?? ''));
      });
    },
    tx: async (hash) => {
      if ((c.missingTx ?? []).includes(hash)) return null;
      const t = txs[hash];
      return t ? { from: t.from, to: t.to, value: t.value, blockNumber: t.block, nonce: t.nonce ?? 0 } : null;
    },
    succeeded: async (hash) => (txs[hash] ? txs[hash].ok !== false : null),
    receipt: async (hash) => (txs[hash] ? { success: txs[hash].ok !== false, fee: txs[hash].fee ?? 0n, logs: [] } : null),
    blockTxs: async (n) => {
      asked.push(`block ${n}`);
      return Object.entries(txs)
        .filter(([, t]) => t.block === n)
        .map(([hash, t]) => ({ hash, from: t.from, to: t.to, value: t.value }));
    },
    tokenBalance: async (token, holder) => {
      const v = (c.tokenBalances ?? {})[`${low(token)}:${low(holder)}`];
      if (v === undefined) throw new Error('no such token');
      return v;
    },
  };
  if (c.explorer !== undefined) {
    r.explorer = async () => {
      if (c.explorer === 'down') throw new Error('explorer down');
      return c.explorer as ExplorerIn[];
    };
    r.explorerOut = async () => {
      if (c.explorer === 'down') throw new Error('explorer down');
      return c.sent ?? [];
    };
  }
  return r;
}

/** A Transfer log of `token` from `from` to S. `data` defaults to one amount word (standard ERC-20). */
const transferLog = (token: Hex, from: Hex, amount: bigint, tx: Hex, block: bigint, extra: Partial<FundLog> = {}): FundLog => ({
  address: token,
  topics: [TRANSFER, topic(from), topic(S)],
  data: `0x${word(amount)}`,
  blockNumber: block,
  transactionHash: tx,
  logIndex: 0,
  ...extra,
});

const ann = (tx: Hex, caller: Hex, block: bigint) => ({ txHash: tx, caller, blockNumber: block });
const hit = (tx: Hex, caller: Hex, block: bigint, metadata: Hex): Hit => ({
  schemeId: 1n,
  stealthAddress: S,
  caller,
  ephemeralPubKey: '0x02' as Hex,
  metadata,
  txHash: tx,
  blockNumber: block,
  metaParsed: parseMetadata(metadata),
});
/** 57-byte token metadata: view tag | selector | token | amount. */
const tokenMeta = (token: Hex, amount: bigint) => `0x2aa9059cbb${word(token).slice(24)}${word(amount)}` as Hex;
const SHORT = '0x2a' as Hex; // view tag only, as most mainnet announcements
const SHORT_25 = `0x2aeeeeeeee${'ab'.repeat(20)}` as Hex; // 25 bytes: still too short for an amount

async function fund(c: Chain, announcements: ReturnType<typeof ann>[], claimedTokens: Hex[] = []): Promise<Funding> {
  const out = await readFunding(reader(c), [{ address: S, announcements, claimedTokens }], { startBlock: 0n });
  return out[low(S)];
}

const guard = (over: Partial<GuardInput>): GuardInput => ({
  destination: FRESH,
  stealthAddress: S,
  walletAddress: KEY,
  payerKnown: true,
  ownStealthAddresses: [S],
  usedDestinations: [],
  historyComplete: true,
  receivedAt: 0,
  isToken: false,
  hasGas: true,
  now: Date.now(),
  ...over,
});
const lvl = (g: GuardInput, id: string) => withdrawChecks(g).find((c) => c.id === id);

// ------------------------------------------------------------------ finding 1: the payer comes from the chain

test('finding 1: a relayer announced, another address paid; H2 now blocks the address that paid', async () => {
  const ANN = h(1);
  const PAY = h(2);
  const c: Chain = {
    balance: parseEther('0.5'),
    txs: { [ANN]: { from: RELAYER, to: null, value: 0n, block: 100n }, [PAY]: { from: PAYER, to: S, value: parseEther('0.5'), block: 101n } },
  };
  const f = await fund(c, [ann(ANN, RELAYER, 100n)]);
  assert.equal(f.payersKnown, true);
  assert.ok(f.payers.includes(low(PAYER)) && f.payers.includes(low(RELAYER)), f.payers.join(','));
  assert.deepEqual(f.eth.map((e) => [e.tx, e.value, e.direct]), [[PAY, parseEther('0.5'), true]]);

  // before: the payer was the announcement transaction sender and caller only, so H2 passed the real payer
  const before = lvl(guard({ destination: PAYER, payer: RELAYER, payers: [RELAYER], payerKnown: true }), 'H2')!;
  assert.equal(before.level, 'ok');
  // now: the funding transaction's sender is a payer
  const now = lvl(guard({ destination: PAYER, payers: f.payers, payerKnown: f.payersKnown }), 'H2')!;
  assert.equal(now.level, 'block');
  assert.match(now.text, /this address paid you/);
  // the announcement caller stays a payer too
  assert.equal(lvl(guard({ destination: RELAYER, payers: f.payers, payerKnown: f.payersKnown }), 'H2')!.level, 'block');
  assert.equal(lvl(guard({ payers: f.payers, payerKnown: f.payersKnown }), 'H2')!.level, 'ok', 'a fresh address still passes');
});

test('finding 1: a token payment names the Transfer log sender and the sender of its transaction; ETH through a contract comes from the explorer', async () => {
  const ANN = h(1);
  const BUY = h(3);
  const tip = parseEther('0.0005');
  const c: Chain = {
    balance: tip,
    txs: { [ANN]: { from: RELAYER, to: null, value: 0n, block: 200n }, [BUY]: { from: BUYER, to: POOL, value: parseEther('0.1'), block: 200n } },
    logs: [transferLog(TOKEN, POOL, 10n ** 21n, BUY, 200n)],
    tokenBalances: { [`${low(TOKEN)}:${low(S)}`]: 10n ** 21n },
    explorer: [{ tx: BUY, from: ROUTER, value: tip, internal: true }],
  };
  const f = await fund(c, [ann(ANN, RELAYER, 200n)]);
  assert.equal(f.payersKnown, true, String(f.gap));
  for (const p of [POOL, BUYER, ROUTER, RELAYER]) assert.ok(f.payers.includes(low(p)), p);
  assert.deepEqual(f.held, [{ token: low(TOKEN), balance: 10n ** 21n, fromLog: true }]);
  for (const d of [BUYER, POOL, ROUTER])
    assert.equal(lvl(guard({ destination: d, payers: f.payers, payerKnown: true, isToken: true, token: { hasCode: true, standardTransfer: true } }), 'H2')!.level, 'block', d);
});

test('finding 1: fail closed. When the chain does not account for what the address holds, H2 never says "not the payer"', async () => {
  const ANN = h(1);
  const PAY = h(2);
  const base: Chain = {
    balance: parseEther('0.5'),
    txs: { [ANN]: { from: PAYER, to: null, value: 0n, block: 100n }, [PAY]: { from: PAYER, to: S, value: parseEther('0.5'), block: 101n } },
  };
  const cases: [string, Chain, string][] = [
    ['more ETH than any payment found', { ...base, balance: parseEther('0.6') }, 'eth'],
    // 0.2.10: its own gap, whose text says to set an RPC in Settings (the list was also asked one address at a time)
    ['logs refused by the node', { ...base, logsDown: true }, 'logs'],
    ['the sender of the payment cannot be read', { ...base, explorer: [], missingTx: [ANN] }, 'sender'],
    ['already sent a transaction, no explorer to list what came in', { ...base, nonce: 1, balance: parseEther('0.1') }, 'spent'],
    ['explorer down after a transaction was sent', { ...base, nonce: 1, balance: parseEther('0.1'), explorer: 'down' }, 'spent'],
    [
      'a token is held that no Transfer log shows arriving',
      { ...base, tokenBalances: { [`${low(TOKEN)}:${low(S)}`]: 5n } },
      'token',
    ],
    ['nothing arrived at all', { ...base, balance: 0n, txs: { [ANN]: base.txs![ANN] } }, 'nothing'],
  ];
  for (const [name, c, gap] of cases) {
    const f = await fund(c, [ann(ANN, PAYER, 100n)], gap === 'token' ? [TOKEN] : []);
    assert.equal(f.payersKnown, false, name);
    assert.equal(f.gap, gap, name);
    const h2 = lvl(guard({ payers: f.payers, payerKnown: f.payersKnown }), 'H2')!;
    assert.equal(h2.level, 'block', name);
    assert.notEqual(h2.text, 'H2: not the payer.', name);
    assert.equal(blocking(withdrawChecks(guard({ payers: f.payers, payerKnown: f.payersKnown }))), true, name);
  }
  // with an explorer, an address that already sent a transaction is accounted for again: since 0.2.11 only when what
  // came in equals the balance plus what left (values and fees of every transaction it signed), not "at least" it
  const PAY2 = h(4);
  const OUT = h(6);
  const spent: Chain = {
    ...base,
    nonce: 1,
    balance: parseEther('0.1'),
    txs: { ...base.txs, [OUT]: { from: S, to: FRESH, value: parseEther('0.399'), block: 150n, nonce: 0, fee: parseEther('0.001') } },
    explorer: [{ tx: PAY, from: PAYER, value: parseEther('0.5'), internal: false }],
  };
  const ok = await fund({ ...spent, sent: [OUT] }, [ann(ANN, PAYER, 100n)]);
  assert.equal(ok.payersKnown, true, String(ok.gap));
  // the 0.2.10 rule (in >= balance) without the list of what it sent: not enough any more
  const atLeast = await fund(spent, [ann(ANN, PAYER, 100n)]);
  assert.equal(atLeast.payersKnown, false);
  assert.equal(atLeast.gap, 'spent');
  // an explorer entry the node does not confirm (wrong value) is not counted
  const lie = await fund(
    {
      ...base,
      balance: parseEther('0.7'),
      txs: { ...base.txs, [PAY2]: { from: ATTACKER, to: S, value: parseEther('0.2'), block: 900n } },
      explorer: [{ tx: PAY2, from: ATTACKER, value: parseEther('0.3'), internal: false }],
    },
    [ann(ANN, PAYER, 100n)],
  );
  assert.equal(lie.payersKnown, false);
  assert.equal(lie.gap, 'eth');
});

test('finding 1: a plain payment is found next to the announcement without an explorer, and the search stops once it adds up', async () => {
  const ANN = h(1);
  const PAY = h(2);
  const r = reader({
    balance: parseEther('0.001'),
    txs: { [ANN]: { from: PAYER, to: null, value: 0n, block: 500n }, [PAY]: { from: PAYER, to: S, value: parseEther('0.001'), block: 502n } },
  });
  const f = (await readFunding(r, [{ address: S, announcements: [ann(ANN, PAYER, 500n)] }], { startBlock: 0n }))[low(S)];
  assert.equal(f.payersKnown, true);
  assert.deepEqual(
    r.asked.filter((x) => x.startsWith('block')),
    ['block 500', 'block 501', 'block 502'],
  );
  // the logs pass starts FUNDING_WINDOW blocks before the announcement (a payer may fund first and announce later)
  assert.ok(r.asked.some((x) => x.startsWith('logs 0-')));
});

// ------------------------------------------------------------------ finding 2: short metadata loses nothing

test('finding 2: short metadata names no asset, the chain does. A token-only payment reaches H5 again', async () => {
  for (const meta of [SHORT, SHORT_25]) {
    const p = parseMetadata(meta);
    assert.equal(p.token, undefined);
    assert.equal(p.amount, undefined);
  }
  const ANN = h(1);
  const PAY = h(5);
  const f = await fund(
    {
      balance: 0n,
      txs: { [ANN]: { from: PAYER, to: null, value: 0n, block: 300n }, [PAY]: { from: PAYER, to: TOKEN, value: 0n, block: 300n } },
      logs: [transferLog(TOKEN, PAYER, 7n * 10n ** 18n, PAY, 300n)],
      tokenBalances: { [`${low(TOKEN)}:${low(S)}`]: 7n * 10n ** 18n },
    },
    [ann(ANN, PAYER, 300n)],
  );
  const v = paymentView([hit(ANN, PAYER, 300n, SHORT)], f);
  assert.equal(v.assetUnknown, null);
  assert.equal(v.unpaid, false);
  assert.deepEqual(f.held.map((x) => [x.token, x.balance]), [[low(TOKEN), 7n * 10n ** 18n]]);
  const tokens = orderTokens([{ address: TOKEN, balance: 7n * 10n ** 18n, check: { hasCode: true, standardTransfer: true } }], f, null);
  assert.equal(tokens.length, 1);
  // the row is a token payment now, so H5 blocks topping it up
  const g = guard({ payers: f.payers, payerKnown: f.payersKnown, isToken: tokens.length > 0, token: tokens[0].check, hasGas: false });
  assert.equal(lvl(g, 'H5')!.level, 'block');
  assert.match(lvl(g, 'H5')!.text, /holds a token but no ETH for gas/);
});

test('finding 2: short metadata with a plain ETH payment shows the amount from the chain and keeps the Receipt', async () => {
  const ANN = h(1);
  const PAY = h(2);
  const f = await fund(
    { balance: parseEther('0.3'), txs: { [ANN]: { from: PAYER, to: null, value: 0n, block: 10n }, [PAY]: { from: PAYER, to: S, value: parseEther('0.3'), block: 11n } } },
    [ann(ANN, PAYER, 10n)],
  );
  const v = paymentView([hit(ANN, PAYER, 10n, SHORT)], f);
  assert.equal(v.sentWei, parseEther('0.3'));
  assert.equal(v.receiptTx, PAY);
  assert.equal(v.assetUnknown, null);
});

test('finding 2: when the asset cannot be determined, H5 is a block or a warning, never a silent pass', async () => {
  const ANN = h(1);
  const txs = { [ANN]: { from: PAYER, to: null, value: 0n, block: 10n } };
  // nothing this client reads arrived (could be a token without logs, or ERC-1155)
  const unseen = await fund({ balance: 0n, txs }, [ann(ANN, PAYER, 10n)]);
  const v1 = paymentView([hit(ANN, PAYER, 10n, SHORT)], unseen);
  assert.equal(v1.assetUnknown, 'unseen');
  assert.equal(v1.unpaid, false, 'short metadata claims no ETH, so the row is not "not paid yet"');
  // the logs could not be read
  const unread = await fund({ balance: parseEther('0.01'), txs, logsDown: true }, [ann(ANN, PAYER, 10n)]);
  assert.equal(paymentView([hit(ANN, PAYER, 10n, SHORT)], unread).assetUnknown, 'unread');
  // no chain evidence at all (the read failed outright)
  assert.equal(paymentView([hit(ANN, PAYER, 10n, SHORT)], undefined).assetUnknown, 'unread');
  for (const reason of ['unread', 'unseen', 'nft'] as const) assert.match(ASSET_UNKNOWN[reason], /\(H5\)/);
  const noGas = guard({ assetUnknown: true, hasGas: false });
  assert.equal(lvl(noGas, 'H5')!.level, 'block');
  const withGas = guard({ assetUnknown: true, hasGas: true });
  assert.equal(lvl(withGas, 'H5')!.level, 'warn');
  assert.deepEqual(warnings(withdrawChecks(withGas)).map((c) => c.id), ['H5']);
  // an ETH payment announced with full metadata that never arrived is still "not paid yet", not unknown
  const v2 = paymentView([hit(ANN, PAYER, 10n, metadataForETH(42, parseEther('1')))], unseen);
  assert.equal(v2.unpaid, true);
  assert.equal(v2.claimedWei, parseEther('1'));
  assert.equal(v2.assetUnknown, null);
});

test('finding 2: the unknown token warning is reachable for a token found on chain without a standard log', async () => {
  const ANN = h(1);
  const PAY = h(6);
  // a Transfer with two data words: not the standard ERC-20 shape
  const odd = transferLog(TOKEN, PAYER, 5n, PAY, 40n, { data: `0x${word(5n)}${word(1n)}` });
  const f = await fund(
    { balance: parseEther('0.002'), txs: { [ANN]: { from: PAYER, to: null, value: 0n, block: 40n }, [PAY]: { from: PAYER, to: TOKEN, value: 0n, block: 40n } }, logs: [odd], tokenBalances: { [`${low(TOKEN)}:${low(S)}`]: 5n } },
    [ann(ANN, PAYER, 40n)],
  );
  assert.equal(f.tokens[0].standard, false);
  assert.deepEqual(f.held.map((x) => x.token), [low(TOKEN)]);
  const tr: TokenReader = {
    getCode: async () => '0x6080',
    getLogs: async ({ fromBlock, toBlock }) => (40n >= fromBlock && 40n <= toBlock ? [odd as never] : []),
    blockNumber: async () => 1_000n,
  };
  const check = await checkToken(tr, TOKEN, S, 40n);
  assert.deepEqual(check, { hasCode: true, standardTransfer: false });
  const c = withdrawChecks(guard({ payers: f.payers, payerKnown: false, isToken: true, token: check, hasGas: true }));
  assert.equal(c.find((x) => x.id === 'token')!.text, NON_STANDARD_TOKEN);
  // an ERC-721 Transfer (four topics) is a token this client cannot withdraw: H5 treats the payment as a token
  const nft = await fund(
    {
      balance: 0n,
      txs: { [ANN]: { from: PAYER, to: null, value: 0n, block: 40n }, [PAY]: { from: PAYER, to: NFT, value: 0n, block: 40n } },
      logs: [{ address: NFT, topics: [TRANSFER, topic(PAYER), topic(S), topic('0x01')], data: '0x', blockNumber: 40n, transactionHash: PAY, logIndex: 1 }],
    },
    [ann(ANN, PAYER, 40n)],
  );
  assert.equal(nft.tokens[0].kind, 'erc721');
  assert.ok(nft.payers.includes(low(PAYER)));
  assert.equal(paymentView([hit(ANN, PAYER, 40n, SHORT)], nft).assetUnknown, 'nft');
});

// ------------------------------------------------------------------ finding 3: every announcement is kept

async function scanKeys() {
  const acct = privateKeyToAccount(generatePrivateKey());
  const keys = keysFromSignature(await acct.signMessage({ message: 'announce-evidence test' }));
  return { keys, meta: parseMetaAddress(metaAddressOf(keys)) };
}

test('finding 3: two announcements for one address stay one row with both announcements, earliest on top', async () => {
  const { keys, meta } = await scanKeys();
  const g = generateStealthAddress(meta);
  const other = generateStealthAddress(meta);
  const logs = [
    // genuine first, then a forged copy with the same ephemeral key and other metadata, then another payment
    { block: 100n, tx: h(1), stealth: g.stealthAddress, eph: g.ephemeralPublicKey, metadata: metadataForETH(g.viewTag, parseEther('0.5')), caller: PAYER },
    { block: 180n, tx: h(2), stealth: g.stealthAddress, eph: g.ephemeralPublicKey, metadata: metadataForETH(g.viewTag, parseEther('5')), caller: ATTACKER },
    { block: 150n, tx: h(3), stealth: other.stealthAddress, eph: other.ephemeralPublicKey, metadata: metadataForETH(other.viewTag, 1n), caller: PAYER },
  ];
  const net: Net = { key: 'local', label: 'test', chain: { id: 31337 } as Net['chain'], rpc: 'http://rpc.invalid', blockscout: null, explorer: '', announcerStartBlock: 0n, dev: true };
  const client = {
    getBlockNumber: async () => 1_000n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      logs
        .filter((l) => l.block >= fromBlock && l.block <= toBlock)
        .sort((x, y) => Number(x.block - y.block))
        .map((l) => ({
          args: { schemeId: 1n, stealthAddress: l.stealth, caller: l.caller, ephemeralPubKey: l.eph, metadata: l.metadata },
          transactionHash: l.tx,
          blockNumber: l.block,
        })),
  } as unknown as PublicClient;
  let progress = { found: 0, checked: 0 };
  const found = await scan(net, client, keys, null, 'rpc', (p) => (progress = p));
  assert.equal(found.length, 2, 'one row per payment address');
  assert.equal(progress.found, 2);
  assert.equal(progress.checked, 3);
  const row = found.find((f) => f.stealthAddress.toLowerCase() === g.stealthAddress.toLowerCase())!;
  assert.equal(row.announcements.length, 2);
  assert.deepEqual(row.announcements.map((a) => a.txHash), [h(1), h(2)], 'earliest first');
  assert.equal(row.txHash, h(1), 'the row starts on the earliest, not on the newest the scan met first');
  assert.equal(row.metaParsed.amount, parseEther('0.5'));
  const single = found.find((f) => f !== row)!;
  assert.equal(single.announcements.length, 1);
  // the same log from both sources (RPC overlap and explorer) still counts once: see scan-sources.test.ts
});

test('finding 3: the row picks the announcement the chain confirms, and warns that more than one points here', async () => {
  const genuine = hit(h(1), PAYER, 100n, metadataForETH(1, parseEther('0.5')));
  const forged = hit(h(2), ATTACKER, 90n, metadataForETH(1, parseEther('5'))); // even an earlier block does not win without evidence
  const f = await fund(
    { balance: parseEther('0.5'), txs: { [h(1)]: { from: PAYER, to: null, value: 0n, block: 100n }, [h(2)]: { from: ATTACKER, to: null, value: 0n, block: 90n }, [h(9)]: { from: PAYER, to: S, value: parseEther('0.5'), block: 101n } } },
    [ann(h(1), PAYER, 100n), ann(h(2), ATTACKER, 90n)],
  );
  for (const hits of [[genuine, forged], [forged, genuine]]) {
    const p = pickAnnouncement(hits, f);
    assert.equal(hits[p.index].txHash, h(1));
    assert.equal(p.matched, true);
    const v = paymentView(hits, f);
    assert.equal(v.multi, true);
  }
  assert.equal(MULTI_ANNOUNCEMENT, 'More than one announcement points to this address; amounts below are read from the chain.');
  // no chain evidence for either: the earliest one, never the newest
  assert.equal(pickAnnouncement([forged, genuine], undefined).matched, false);
  assert.equal([forged, genuine][pickAnnouncement([forged, genuine], undefined).index].txHash, h(2));
  assert.equal(paymentView([genuine], f).multi, false);
});

// ------------------------------------------------------------------ finding 4: a forged later announcement decides nothing

test('finding 4: "sent 5 ETH" claimed on a 0.5 ETH payment: the row shows 0.5 from the chain, H2 still blocks the real payer', async () => {
  const PAY = h(9);
  const hits = [hit(h(2), ATTACKER, 180n, metadataForETH(1, parseEther('5'))), hit(h(1), PAYER, 100n, metadataForETH(1, parseEther('0.5')))]; // newest first, as the scan met them
  const f = await fund(
    {
      balance: parseEther('0.5'),
      txs: { [h(1)]: { from: PAYER, to: null, value: 0n, block: 100n }, [h(2)]: { from: ATTACKER, to: null, value: 0n, block: 180n }, [PAY]: { from: PAYER, to: S, value: parseEther('0.5'), block: 101n } },
    },
    [ann(h(2), ATTACKER, 180n), ann(h(1), PAYER, 100n)],
  );
  const v = paymentView(hits, f);
  assert.equal(v.sentWei, parseEther('0.5'));
  assert.equal(v.claimedWei, null, 'no claimed figure on a paid row');
  assert.equal(hits[v.primary].txHash, h(1));
  assert.equal(v.receiptTx, PAY, 'the Receipt stands on the payment transaction found on chain');
  assert.ok(f.payers.includes(low(PAYER)) && f.payers.includes(low(ATTACKER)));
  assert.equal(lvl(guard({ destination: PAYER, payers: f.payers, payerKnown: f.payersKnown }), 'H2')!.level, 'block');
  assert.equal(claimMatches(hits[0].metaParsed, f), false);
});

test('finding 4: a forged ETH claim cannot hide a token payment or switch the Receipt on; a forged token claim cannot switch it off', async () => {
  const BUY = h(7);
  const tokenOnly = await fund(
    {
      balance: 0n,
      txs: { [h(1)]: { from: BUYER, to: null, value: 0n, block: 100n }, [h(2)]: { from: ATTACKER, to: null, value: 0n, block: 150n }, [BUY]: { from: BUYER, to: POOL, value: 0n, block: 100n } },
      logs: [transferLog(TOKEN, POOL, 3n * 10n ** 18n, BUY, 100n)],
      tokenBalances: { [`${low(TOKEN)}:${low(S)}`]: 3n * 10n ** 18n, [`${low(NFT)}:${low(S)}`]: 0n },
    },
    [ann(h(1), BUYER, 100n), ann(h(2), ATTACKER, 150n)],
    [TOKEN, NFT],
  );
  const hits = [hit(h(2), ATTACKER, 150n, metadataForETH(1, parseEther('1'))), hit(h(1), BUYER, 100n, tokenMeta(TOKEN, 3n * 10n ** 18n))];
  const v = paymentView(hits, tokenOnly);
  assert.equal(hits[v.primary].txHash, h(1), 'the token claim matches the Transfer log');
  assert.equal(v.receiptTx, null, 'no plain ETH payment, so no Receipt, whatever the newest announcement says');
  assert.equal(v.sentWei, 0n);
  assert.equal(v.unpaid, false);
  const tokens = orderTokens(
    tokenOnly.held.map((x) => ({ address: x.token, balance: x.balance ?? 0n, check: { hasCode: true, standardTransfer: true } })),
    tokenOnly,
    low(TOKEN),
  );
  assert.deepEqual(tokens.map((t) => t.address), [low(TOKEN)], 'the claimed token without a balance is not offered');
  assert.equal(lvl(guard({ payers: tokenOnly.payers, payerKnown: tokenOnly.payersKnown, isToken: true, token: tokens[0].check, hasGas: false }), 'H5')!.level, 'block');
  for (const p of [BUYER, POOL]) assert.ok(tokenOnly.payers.includes(low(p)), p);

  const PAY = h(8);
  const ethPaid = await fund(
    { balance: parseEther('0.2'), txs: { [h(1)]: { from: PAYER, to: null, value: 0n, block: 100n }, [h(2)]: { from: ATTACKER, to: null, value: 0n, block: 150n }, [PAY]: { from: PAYER, to: S, value: parseEther('0.2'), block: 100n } } },
    [ann(h(1), PAYER, 100n), ann(h(2), ATTACKER, 150n)],
    [TOKEN],
  );
  const v2 = paymentView([hit(h(2), ATTACKER, 150n, tokenMeta(TOKEN, 1n)), hit(h(1), PAYER, 100n, SHORT)], ethPaid);
  assert.equal(v2.receiptTx, PAY);
  assert.equal(v2.sentWei, parseEther('0.2'));
  assert.equal(ethPaid.payersKnown, true, String(ethPaid.gap));
});

// ------------------------------------------------------------------ the explorer reader

test('Blockscout incoming: plain transactions and internal transfers to the address, other rows skipped', async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (u: string) => {
    seen.push(u);
    const url = new URL(u);
    const body = url.pathname.endsWith('/internal-transactions')
      ? { items: [{ transaction_hash: h(3), from: { hash: ROUTER }, to: { hash: S }, value: '500', success: true }, { transaction_hash: h(4), from: { hash: ROUTER }, to: { hash: S }, value: '9', success: false }], next_page_params: null }
      : {
          items: [
            { hash: h(2), from: { hash: PAYER }, to: { hash: S }, value: '1000', status: 'ok' },
            { hash: h(5), from: { hash: S }, to: { hash: FRESH }, value: '1', status: 'ok' },
            { hash: h(6), from: { hash: PAYER }, to: { hash: S }, value: '0', status: 'ok' },
            { hash: h(7), from: { hash: PAYER }, to: { hash: S }, value: '3', status: 'error' },
          ],
          next_page_params: null,
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const got = await blockscoutIncoming('https://bs.invalid/api/v2')(S);
  assert.deepEqual(got, [
    { tx: h(2), from: PAYER, value: 1000n, internal: false },
    { tx: h(3), from: ROUTER, value: 500n, internal: true },
  ]);
  assert.ok(seen.every((u) => new URL(u).searchParams.get('filter') === 'to'));
  globalThis.fetch = (async () => new Response('busy', { status: 400 })) as typeof fetch;
  await assert.rejects(blockscoutIncoming('https://bs.invalid/api/v2')(S));
});
