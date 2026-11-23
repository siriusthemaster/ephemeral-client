// Bug bounty 29.10 (client 0.2.11-beta), what reached a payment address.
// F12: readFunding read token logs to the address only from FUNDING_WINDOW (7,200 blocks, about a day) before its first
// announcement. A token sent earlier than that was never seen: its sender was no payer, and H2 said "not the payer"
// for a withdrawal back to it. Since 0.2.11 the blocks before the window are read too: with an explorer, every token
// transfer it lists there is confirmed from its receipt on the node; without one (or when it fails), the node is read
// from the Announcer's start. One that cannot be confirmed leaves the payers unknown (gap `token`, or `logs`).
// F17: a claimed token whose balanceOf could not be read counted as a zero balance, so what the address holds looked
// fully read. Since 0.2.11 that is "not read" (assetsRead false): H5 then treats the payment as a possible token payment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther, type Hex } from 'viem';
import { FUNDING_WINDOW, paymentView, readFunding, type FundLog, type FundingReader, type Hit } from '../src/lib/funding';
import { withdrawChecks, type GuardInput } from '../src/lib/guards';
import { parseMetadata } from '../src/lib/stealth';

const S = '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a' as Hex;
const P1 = '0x1111111111111111111111111111111111111111' as Hex; // paid the ETH and announced it
const SENDER = '0x2222222222222222222222222222222222222222' as Hex; // sent a token long before the announcement
const TOKEN = '0x9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a' as Hex;
const KEY = '0x7777777777777777777777777777777777777777' as Hex;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const word = (v: bigint | string) => (typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '').toLowerCase()).padStart(64, '0');
const topic = (a: string) => `0x${word(a)}` as Hex;
const low = (a: string) => a.toLowerCase() as Hex;

const ANN = h(1);
const PAY = h(2);
const TOK = h(3);
const ANN_BLOCK = 8_000n; // the window starts at 800
const TOKEN_BLOCK = 100n; // 7,900 blocks before the announcement: outside the window
const AMOUNT = parseEther('0.2');
const tokenLog: FundLog = {
  address: TOKEN,
  topics: [TRANSFER, topic(SENDER), topic(S)],
  data: `0x${word(5n * 10n ** 18n)}`,
  blockNumber: TOKEN_BLOCK,
  transactionHash: TOK,
  logIndex: 0,
};

type Opts = {
  explorerTokens?: { tx: Hex; blockNumber: bigint | null }[] | 'down';
  receiptDown?: boolean;
  logsRefused?: (from: bigint, to: bigint) => boolean;
  tokenBalanceDown?: boolean;
};

function reader(o: Opts = {}): FundingReader & { asked: string[] } {
  const asked: string[] = [];
  const txs: Record<string, { from: Hex; to: Hex | null; value: bigint; block: bigint }> = {
    [ANN]: { from: P1, to: null, value: 0n, block: ANN_BLOCK },
    [PAY]: { from: P1, to: S, value: AMOUNT, block: ANN_BLOCK + 1n },
    [TOK]: { from: SENDER, to: TOKEN, value: 0n, block: TOKEN_BLOCK },
  };
  const r: FundingReader & { asked: string[] } = {
    asked,
    head: async () => 9_000n,
    balance: async () => AMOUNT,
    nonce: async () => 0,
    getLogs: async ({ fromBlock, toBlock, topics }) => {
      asked.push(`logs ${fromBlock}-${toBlock}`);
      if (o.logsRefused?.(fromBlock, toBlock)) throw new Error('refused');
      if (topics[0] !== TRANSFER) return [];
      return TOKEN_BLOCK >= fromBlock && TOKEN_BLOCK <= toBlock ? [tokenLog] : [];
    },
    tx: async (hash) => {
      const t = txs[hash];
      return t ? { from: t.from, to: t.to, value: t.value, blockNumber: t.block, nonce: 0 } : null;
    },
    succeeded: async (hash) => (txs[hash] ? true : null),
    receipt: async (hash) => {
      asked.push(`receipt ${hash.slice(-2)}`);
      if (o.receiptDown) throw new Error('down');
      return hash === TOK ? { success: true, fee: 0n, logs: [tokenLog, { ...tokenLog, topics: [TRANSFER, topic(S), topic(SENDER)] }] } : null;
    },
    blockTxs: async (n) => (n === ANN_BLOCK + 1n ? [{ hash: PAY, from: P1, to: S, value: AMOUNT }] : []),
    tokenBalance: async () => {
      if (o.tokenBalanceDown) throw new Error('balanceOf reverted');
      return 5n * 10n ** 18n;
    },
  };
  if (o.explorerTokens !== undefined)
    r.explorerTokens = async () => {
      if (o.explorerTokens === 'down') throw new Error('explorer down');
      return o.explorerTokens as { tx: Hex; blockNumber: bigint | null }[];
    };
  return r;
}

async function fund(r: FundingReader, claimedTokens: Hex[] = []) {
  return (await readFunding(r, [{ address: S, announcements: [{ txHash: ANN, caller: P1, blockNumber: ANN_BLOCK }], claimedTokens }], { startBlock: 0n }))[low(S)];
}

const guard = (destination: Hex, f: { payers: Hex[]; payersKnown: boolean }, extra: Partial<GuardInput> = {}): GuardInput => ({
  destination,
  stealthAddress: S,
  walletAddress: KEY,
  payers: f.payers,
  payerKnown: f.payersKnown,
  ownStealthAddresses: [S],
  usedDestinations: [],
  historyComplete: true,
  receivedAt: 0,
  isToken: false,
  hasGas: true,
  now: 10 * 3600_000,
  ...extra,
});
const check = (g: GuardInput, id: string) => withdrawChecks(g).find((c) => c.id === id)!;

test('F12: without an explorer, a token sent more than 7,200 blocks before the announcement is read from the node', async () => {
  assert.ok(ANN_BLOCK - TOKEN_BLOCK > FUNDING_WINDOW);
  const r = reader();
  const f = await fund(r);
  assert.ok(f.payers.includes(low(SENDER)), 'the token sender is a payer');
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.equal(check(guard(SENDER, f), 'H2').level, 'block');
  assert.equal(check(guard(SENDER, f), 'H2').text, 'H2: this address paid you. Sending the payment back links both ends.');
  assert.ok(f.held.some((x) => x.token === low(TOKEN) && x.fromLog));
  // the older blocks go to the node in one piece first, from the Announcer's start (here 0) to the window
  assert.ok(r.asked.includes('logs 0-799'), r.asked.join(','));
});

test('F12: with an explorer, its token transfers before the window are confirmed from the receipt, not the explorer', async () => {
  const r = reader({ explorerTokens: [{ tx: TOK, blockNumber: TOKEN_BLOCK }] });
  const f = await fund(r);
  assert.ok(f.payers.includes(low(SENDER)));
  assert.equal(f.payersKnown, true, String(f.gap));
  assert.ok(r.asked.includes('receipt 03'));
  assert.ok(!r.asked.includes('logs 0-799'), 'the node is not asked for the older blocks');
  // a Transfer in the same receipt from the address to someone else is not something that reached it
  assert.equal(f.tokens.length, 1);
});

test('F12: a listed transfer the node cannot confirm, or older blocks the node refuses, leave the payers unknown', async () => {
  const unconfirmed = await fund(reader({ explorerTokens: [{ tx: TOK, blockNumber: null }], receiptDown: true }));
  assert.equal(unconfirmed.payersKnown, false);
  assert.equal(unconfirmed.gap, 'token');
  assert.equal(unconfirmed.assetsRead, false);
  assert.equal(check(guard(SENDER, unconfirmed), 'H2').level, 'block');
  // an explorer that cannot be read: the node is read instead, from the Announcer's start
  const down = await fund(reader({ explorerTokens: 'down' }));
  assert.ok(down.payers.includes(low(SENDER)));
  assert.equal(down.payersKnown, true, String(down.gap));
  // and when the node refuses those blocks too, at every size
  const refused = await fund(reader({ explorerTokens: 'down', logsRefused: (from) => from < 800n }));
  assert.equal(refused.payersKnown, false);
  assert.equal(refused.gap, 'logs');
  const noExplorer = await fund(reader({ logsRefused: (from) => from < 800n }));
  assert.equal(noExplorer.gap, 'logs');
});

// ------------------------------------------------------------------ F17

/** 57-byte token metadata: view tag | transfer selector | token | amount. */
const tokenMeta = (token: Hex, amount: bigint) => `0x2aa9059cbb${word(token).slice(24)}${word(amount)}` as Hex;

test('F17: a claimed token whose balance cannot be read is not a zero balance: what the address holds is not known', async () => {
  // a payment that is only ETH on chain, with an announcement that claims a token whose balanceOf reverts
  const r = reader({ tokenBalanceDown: true, explorerTokens: [] });
  const f = await fund(r, [TOKEN]);
  assert.deepEqual(f.held, [{ token: low(TOKEN), fromLog: false, balance: null }]);
  assert.equal(f.assetsRead, false, 'a balance that could not be read');
  // H2 is not locked by it: a token that always reverts must not be able to lock Withdraw
  assert.equal(f.payersKnown, true, String(f.gap));
  const hit: Hit = {
    schemeId: 1n,
    stealthAddress: S,
    caller: P1,
    ephemeralPubKey: '0x02' as Hex,
    metadata: tokenMeta(TOKEN, 5n),
    txHash: ANN,
    blockNumber: ANN_BLOCK,
    metaParsed: parseMetadata(tokenMeta(TOKEN, 5n)),
  };
  const v = paymentView([hit], f);
  assert.equal(v.assetUnknown, 'unread');
  // H5 then warns (the payment has ETH for gas) instead of saying it pays its own gas
  const h5 = check(guard('0x8888888888888888888888888888888888888888', f, { assetUnknown: !!v.assetUnknown }), 'H5');
  assert.equal(h5.level, 'warn');
  assert.notEqual(h5.text, 'H5: pays its own gas.');
  // with the balance read, nothing changes for an ETH payment
  const ok = await fund(reader({ explorerTokens: [] }), []);
  assert.equal(ok.assetsRead, true);
});
