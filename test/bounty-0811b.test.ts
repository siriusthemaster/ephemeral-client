// Bug bounty 8 Nov, afternoon round (client 0.2.14-beta). Each test names the report it covers.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, custom, type Hex } from 'viem';
import { mainnet } from 'viem/chains';
import { loadWithdrawalHistory } from '../src/lib/history';
import { historyNodeFor } from '../src/lib/io';
import { NETS } from '../src/lib/chains';

const net = NETS[0];
const S1 = '0x1111111111111111111111111111111111111111' as Hex; // a payment address (no code)
const EOA = '0xeeee00000000000000000000000000000000000e' as Hex; // a plain destination
const FWD = '0xf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0' as Hex; // a forwarder now
const CLEARED = '0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1' as Hex; // delegated at block 100, cleared since
const DELEGATED = `0xef0100${'42'.repeat(20)}`;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Blockscout: S1 sent one plain ETH transaction to `to` at block 100 (none when `to` is null). */
function explorer(to: Hex | null) {
  globalThis.fetch = (async (u: string) => {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S1.toLowerCase()}/transactions`))
      return json({
        items: to ? [{ hash: `0x${'cd'.repeat(32)}`, from: { hash: S1 }, to: { hash: to }, value: '5000', raw_input: '0x', block_number: 100 }] : [],
        next_page_params: null,
      });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
}

/** A real viem client over a scripted node: eth_getCode answers by address and block, the way a node does. */
function viemClient(seen: unknown[][] = []) {
  return createPublicClient({
    chain: mainnet,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method === 'eth_blockNumber') return '0x3e8';
        if (method === 'eth_getLogs') return [];
        if (method === 'eth_getCode') {
          const [a, tag] = params as [string, string];
          seen.push([a.toLowerCase(), tag]);
          if (a.toLowerCase() === FWD.toLowerCase()) return '0x6080604052';
          if (a.toLowerCase() === CLEARED.toLowerCase()) return tag === '0x64' ? DELEGATED : '0x';
          return '0x';
        }
        throw new Error(`unexpected ${method}`);
      },
    }),
  });
}
const tokenLogs = (seen?: unknown[][]) => ({ node: historyNodeFor(viemClient(seen) as never), fromBlock: 0n, firstBlock: { [S1.toLowerCase()]: 50n } });

test('accpoww L-EOA-1: viem answers undefined for an address without code, and that is no code, not unread', async () => {
  explorer(EOA);
  const sent = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, tokenLogs(), [S1]);
  assert.equal(sent.ok, true, 'a plain ETH send to a plain address is a complete history');
  assert.deepEqual(sent.history, [{ from: S1, to: EOA }]);
  explorer(null);
  const none = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 0 }, tokenLogs(), [S1]);
  assert.equal(none.ok, true, 'a payment address without code and without sends is complete');
  // control: a send to a contract still leaves it incomplete
  explorer(FWD);
  assert.equal((await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, tokenLogs(), [S1])).ok, false);
});

test('Rusdi 8 Nov R1: the block of a past send reaches eth_getCode, so a delegation cleared later still counts', async () => {
  const seen: unknown[][] = [];
  explorer(CLEARED);
  const r = await loadWithdrawalHistory(net, [S1], undefined, { [S1]: 1 }, tokenLogs(seen), [S1]);
  assert.equal(r.ok, false, 'the destination forwarded the ETH when it arrived');
  assert.ok(seen.some(([a, tag]) => a === CLEARED.toLowerCase() && tag === '0x64'), 'the code was read at block 100');
});

// ------------------------------------------------------------------ guards: both address forms (Makino, Rusdi 8 Nov)
import { withdrawChecks, l1Of, type GuardInput } from '../src/lib/guards';
const ALIAS = 0x1111000000000000000000000000000000001111n;
const aliasOf = (a: string) => `0x${((BigInt(a) + ALIAS) % (1n << 160n)).toString(16).padStart(40, '0')}` as Hex;
const KEY = '0x2222222222222222222222222222222222222222' as Hex;
const PAYER_C = '0x3333333333333333333333333333333333333333' as Hex; // an L1 contract that paid
const REG_C = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a' as Hex; // an L1 contract that registered the meta-address
const GAS_C = '0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b' as Hex;
const g0: GuardInput = {
  destination: '0x6666666666666666666666666666666666666666',
  stealthAddress: S1,
  walletAddress: KEY,
  registrants: [KEY, REG_C],
  payer: PAYER_C,
  payerKnown: true,
  ownStealthAddresses: [S1],
  usedDestinations: [],
  historyComplete: true,
  receivedAt: Date.now() - 2 * 3600_000,
  isToken: false,
  hasGas: true,
  now: Date.now(),
};
const lvl = (c: ReturnType<typeof withdrawChecks>, id: string) => c.find((x) => x.id === id)?.level;

test('Makino 8 Nov: a destination typed in the alias form of a linked L1 contract is linked too', () => {
  assert.equal(l1Of(aliasOf(PAYER_C)), PAYER_C.toLowerCase());
  assert.equal(lvl(withdrawChecks({ ...g0, destination: aliasOf(REG_C) }), 'H1'), 'block', 'H1: alias of a registrant');
  assert.equal(lvl(withdrawChecks({ ...g0, destination: aliasOf(PAYER_C) }), 'H2'), 'block', 'H2: alias of the payer');
  const tok = { ...g0, isToken: true, tokenAddress: '0x00000000000000000000000000000000000000aa' as Hex, token: { hasCode: true, standardTransfer: true } };
  assert.equal(lvl(withdrawChecks({ ...tok, destination: aliasOf(GAS_C), gasFrom: [GAS_C] }), 'H5'), 'block', 'H5: gas from the destination, typed as its alias');
  // controls: the plain forms still block, an unrelated address passes
  assert.equal(lvl(withdrawChecks({ ...g0, destination: PAYER_C }), 'H2'), 'block');
  assert.equal(lvl(withdrawChecks({ ...tok, gasFrom: [GAS_C] }), 'H5'), 'ok');
});

test('Rusdi 8 Nov R2: gas from the real address of a registrant recorded under its alias blocks H5; a shared payer warns', () => {
  const tok = { ...g0, isToken: true, tokenAddress: '0x00000000000000000000000000000000000000aa' as Hex, token: { hasCode: true, standardTransfer: true } };
  assert.equal(lvl(withdrawChecks({ ...tok, registrants: [KEY, aliasOf(REG_C)], gasFrom: [REG_C] }), 'H5'), 'block');
  const P2 = '0x4545454545454545454545454545454545454545' as Hex;
  assert.equal(lvl(withdrawChecks({ ...tok, otherPayers: [aliasOf(P2)], gasFrom: [P2] }), 'H5'), 'warn');
  assert.equal(lvl(withdrawChecks({ ...tok, otherPayers: [P2], gasFrom: [P2] }), 'H5'), 'warn', 'control: plain form');
});

test('Akbar 8 Nov: an arrival time that could not be read warns on timing instead of using the announcement time', () => {
  const c = withdrawChecks({ ...g0, receivedAt: Date.now() - 3 * 3600_000, receivedAtUnknown: true });
  assert.equal(lvl(c, 'time'), 'warn');
  assert.equal(lvl(withdrawChecks({ ...g0, receivedAt: Date.now() - 3 * 3600_000 }), 'time'), undefined, 'control: read and old');
});

// ------------------------------------------------------------------ send, finish, register (444, Akbar 8 Nov)
import * as io from '../src/lib/io';
const ORIG = `0x${'aa'.repeat(32)}` as Hex;
const REPL = `0x${'bb'.repeat(32)}` as Hex;
const ST = '0x2525252525252525252525252525252525252525' as Hex;
const payWallet = { chain: mainnet, sendTransaction: async () => ORIG } as never;
const waitWith = (reason: string | null, status = 'success', repl: { to: string; value: bigint } = { to: ST, value: 1n }) =>
  ({
    // 0.2.20: the payer's next nonce is read before the wallet is asked (Finish waits for it)
    getTransactionCount: async () => 0,
    waitForTransactionReceipt: async (p: { onReplaced?: (r: unknown) => void }) => {
      if (reason) p.onReplaced?.({ reason, transaction: { hash: REPL, ...repl }, replacedTransaction: { hash: ORIG }, transactionReceipt: { status } });
      return { transactionHash: reason ? REPL : ORIG, status, logs: [] };
    },
    getBalance: async () => 0n,
  }) as never;

test('444 8 Nov: a sped-up payment keeps the replacement hash; a cancelled or reverted one is not done', async () => {
  const kept: (Hex | undefined)[] = [];
  assert.equal(await io.payStealth(payWallet, waitWith('repriced'), KEY, ST, 1n, (_s, h) => kept.push(h)), REPL);
  assert.deepEqual(kept, [ORIG, REPL], 'the replacement hash reaches the stored pending payment');
  await assert.rejects(io.payStealth(payWallet, waitWith('cancelled'), KEY, ST, 1n, () => {}), /cancelled/);
  await assert.rejects(io.payStealth(payWallet, waitWith(null, 'reverted'), KEY, ST, 1n, () => {}), /failed on chain/);
  assert.equal(await io.payStealth(payWallet, waitWith(null), KEY, ST, 1n, () => {}), ORIG, 'control');
  // 0.2.19 (bug bounty #109): a replacement that pays another address or another amount is not this payment
  const OTHER = '0x9999999999999999999999999999999999999999';
  await assert.rejects(io.payStealth(payWallet, waitWith('replaced', 'success', { to: OTHER, value: 1n }), KEY, ST, 1n, () => {}), /replaced the payment/);
  await assert.rejects(io.payStealth(payWallet, waitWith('replaced', 'success', { to: ST, value: 2n }), KEY, ST, 1n, () => {}), /replaced the payment/);
  assert.equal(await io.payStealth(payWallet, waitWith('replaced', 'success', { to: ST.toUpperCase().replace('0X', '0x'), value: 1n }), KEY, ST, 1n, () => {}), REPL);
});

test('0.2.19 (bug bounty #51): a payment the wallet was asked for without a saved hash waits while the account has a pending transaction', async () => {
  const chain = (latest: number, pending: number) =>
    ({
      getTransactionReceipt: async () => {
        throw Object.assign(new Error('nf'), { name: 'TransactionReceiptNotFoundError' });
      },
      getBalance: async () => 0n,
      getTransactionCount: async (q: { address: string; blockTag?: string }) =>
        q.address.toLowerCase() === ST.toLowerCase() ? 0 : q.blockTag === 'pending' ? pending : latest,
    }) as never;
  const p = { ...pend, transferTx: undefined, sendingAt: 1 };
  const c = await io.checkFinish(chain(5, 6), p, KEY);
  assert.equal(!c.offer && c.why, 'pending');
});

test('0.2.19 (bug bounty #42): Finish payment holds a lock per one-time address across tabs', () => {
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  let t = 1_000_000;
  const a = io.finishLock(ST, () => t, store);
  const b = io.finishLock(ST, () => t, store);
  assert.equal(a.take(), true);
  assert.equal(b.take(), false, 'a second tab is refused');
  a.release();
  assert.equal(b.take(), true, 'free again after release');
  t += 700_000;
  assert.equal(io.finishLock(ST, () => t, store).take(), true, 'a lock left behind for 10 minutes expires');
});

const memoryStore = () => {
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  return { mem, store };
};
const lockKey = `eph:finish-lock:${ST.toLowerCase()}`;
const lockIdOf = (value: string) => value.slice(value.indexOf('-') + 1);

test('a renewed finish lock stays held past 10 minutes and a second take fails', () => {
  const { mem, store } = memoryStore();
  let t = 1_000_000;
  const a = io.finishLock(ST, () => t, store);
  assert.equal(a.renew(), false, 'renew does nothing until this tab holds the lock');
  assert.equal(a.take(), true);
  const first = mem.get(lockKey)!;
  const lockId = lockIdOf(first);
  t += 9 * 60_000;
  assert.equal(a.renew(), true);
  const renewed = mem.get(lockKey)!;
  assert.equal(lockIdOf(renewed), lockId, 'renew keeps the same lock id');
  assert.equal(Number(renewed.split('-')[0]), t, 'renew rewrites only the timestamp');
  assert.equal(io.finishLock(ST, () => t, store).renew(), false, 'another tab cannot renew a lock it does not own');
  assert.equal(mem.get(lockKey), renewed, 'a refused renew does not rewrite the lock');
  t += 9 * 60_000;
  assert.ok(t - 1_000_000 > 600_000);
  assert.equal(io.finishLock(ST, () => t, store).take(), false, 'the renewed lock is still held');
  a.release();
  assert.equal(io.finishLock(ST, () => t, store).take(), true, 'the owner can release after renewing');
});

test('a finish in flight past 10 minutes keeps the lock when it is renewed', () => {
  // One renew every 60s is the heartbeat Finish payment runs while the payment is in flight.
  const flight = (renew: boolean) => {
    const { store } = memoryStore();
    let t = 5_000_000;
    const tabA = io.finishLock(ST, () => t, store);
    assert.equal(tabA.take(), true);
    const started = t;
    for (let i = 0; i < 11; i++) {
      t += 60_000;
      if (renew) assert.equal(tabA.renew(), true);
    }
    assert.ok(t - started > 600_000);
    return io.finishLock(ST, () => t, store).take();
  };
  assert.equal(flight(true), false, 'with renew the other tab cannot take the lock');
  assert.equal(flight(false), true, 'without renew the lock expires and the other tab can take it');
});

import { generateStealthAddress, metadataForETH } from '../src/lib/stealth';
import { META, PAYER, announcementLog, receipt } from './send-mocks';

test('a one-time address that is funded before broadcast is not paid', async () => {
  const amount = 10n ** 15n;
  const g = generateStealthAddress(META);
  const metadata = metadataForETH(g.viewTag, amount);
  const announceTx = `0x${'cd'.repeat(32)}` as Hex;
  const sent = { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata };
  const announced = receipt(announceTx, 'success', [announcementLog(sent, { tx: announceTx })]);
  let balanceReads = 0;
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      if (hash === announceTx) return announced;
      throw Object.assign(new Error('nf'), { name: 'TransactionReceiptNotFoundError' });
    },
    getTransaction: async () => {
      throw Object.assign(new Error('nf'), { name: 'TransactionNotFoundError' });
    },
    getBalance: async () => {
      balanceReads += 1;
      return balanceReads > 1 ? 1n : 0n;
    },
    getTransactionCount: async () => 0,
    waitForTransactionReceipt: async () => {
      throw new Error('the payment was broadcast');
    },
  };
  let broadcasts = 0;
  const wallet = {
    chain: mainnet,
    sendTransaction: async () => {
      broadcasts += 1;
      return ORIG;
    },
  };
  const pending = {
    stealthAddress: g.stealthAddress,
    announceTx,
    amountWei: amount.toString(),
    ephemeralPublicKey: g.ephemeralPublicKey,
    metadata,
    caller: PAYER,
  };
  await assert.rejects(io.finishPayment(wallet as never, client as never, PAYER, pending, () => {}), /already received ETH/);
  assert.equal(broadcasts, 0, 'finishPayment does not broadcast');

  await assert.rejects(
    io.payStealth(wallet as never, { ...client, getBalance: async () => 1n } as never, PAYER, g.stealthAddress, amount, () => {}),
    /already received ETH/,
  );
  assert.equal(broadcasts, 0, 'payStealth does not broadcast');
});

const chainFor = (o: { balance?: bigint; nonce?: number }) =>
  ({
    getTransactionReceipt: async () => {
      throw Object.assign(new Error('nf'), { name: 'TransactionReceiptNotFoundError' });
    },
    getTransaction: async () => {
      throw Object.assign(new Error('nf'), { name: 'TransactionNotFoundError' });
    },
    getBalance: async () => o.balance ?? 0n,
    getTransactionCount: async () => o.nonce ?? 0,
  }) as never;
const pend = { stealthAddress: ST, announceTx: `0x${'cc'.repeat(32)}` as Hex, amountWei: '1', transferTx: ORIG, caller: KEY };

test('444 8 Nov: a recorded payment gone from the network but whose one-time address was paid reads as paid', async () => {
  const why = (c: io.FinishCheck) => (c.offer ? 'offer' : c.why);
  assert.equal(why(await io.checkFinish(chainFor({ balance: 10n ** 18n }), pend)), 'funded');
  assert.equal(why(await io.checkFinish(chainFor({}), pend)), 'unseen', 'control: nothing arrived');
});

test('Akbar 8 Nov: Finish payment is refused to an account other than the one that announced', async () => {
  const OTHER_ACC = '0x8888888888888888888888888888888888888888' as Hex;
  const c = await io.checkFinish(chainFor({}), { ...pend, transferTx: undefined }, OTHER_ACC);
  assert.equal(c.offer, false);
  assert.equal(!c.offer && c.why, 'account');
  await assert.rejects(io.finishPayment(payWallet, chainFor({}), OTHER_ACC, { ...pend, transferTx: undefined }, () => {}), /another account/);
});

test('Akbar 8 Nov: a reverted or cancelled registration throws instead of reading as registered', async () => {
  const regLog = { address: '0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538', topics: [], data: '0x' };
  const w = (status: string, logs: unknown[], reason?: string) =>
    ({
      waitForTransactionReceipt: async (p: { onReplaced?: (r: unknown) => void }) => {
        if (reason) p.onReplaced?.({ reason, transaction: { hash: REPL } });
        return { status, logs };
      },
    }) as never;
  await assert.rejects(io.waitRegistration(w('reverted', []), ORIG), /failed on chain/);
  await assert.rejects(io.waitRegistration(w('success', []), ORIG), /failed on chain/, 'no Registry event');
  await assert.rejects(io.waitRegistration(w('success', [regLog], 'cancelled'), ORIG), /cancelled/);
  await io.waitRegistration(w('success', [regLog]), ORIG); // control
});

// ------------------------------------------------------------------ scan window on Base (Akbar 8 Nov)
import { scan } from '../src/lib/scan';
test('Akbar 8 Nov: "Last 7 days" on Base reaches back 7 days of 2 s blocks over RPC', async () => {
  const base = NETS.find((n) => n.key === 'base')!;
  const froms: bigint[] = [];
  const head = 40_000_000n;
  const client = {
    getBlockNumber: async () => head,
    getLogs: async (q: { fromBlock: bigint }) => {
      froms.push(q.fromBlock);
      return [];
    },
  } as never;
  await scan(base, client, {} as never, 7, 'rpc', () => {});
  assert.equal(froms[froms.length - 1], head - 7n * 43_200n, 'the oldest block read');
  froms.length = 0;
  await scan(NETS[0], { ...(client as object), getBlockNumber: async () => 24_000_000n } as never, {} as never, 7, 'rpc', () => {});
  assert.equal(froms[froms.length - 1], 24_000_000n - 7n * 7_200n, 'control: Ethereum');
});

// ------------------------------------------------------------------ H1 registrants from the Registry (Rusdi 8 Nov)
import { registrantsOf } from '../src/lib/announcements';
import { encodeAbiParameters, encodeEventTopics } from 'viem';
import { registryAbi } from '../src/lib/abi';
test('Rusdi 8 Nov R2: every wallet that published the meta-address in the Registry is found, the request names nobody', async () => {
  const META = `0x${'02'.repeat(33)}${'03'.repeat(33)}` as Hex;
  const W3 = '0x3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a' as Hex;
  const log = (who: Hex, meta: Hex) => ({
    topics: encodeEventTopics({ abi: registryAbi, eventName: 'StealthMetaAddressSet', args: { registrant: who, schemeId: 1n } }),
    data: encodeAbiParameters([{ type: 'bytes' }], [meta]),
    transaction_hash: ORIG,
    block_number: 1,
  });
  const urls: string[] = [];
  globalThis.fetch = (async (u: string) => {
    urls.push(u);
    const page = new URL(u).searchParams.get('p');
    return json(page ? { items: [log(W3, META)], next_page_params: null } : { items: [log(KEY, `0x${'04'.repeat(66)}`), log(KEY, META)], next_page_params: { p: 2 } });
  }) as typeof fetch;
  const r = await registrantsOf(NETS[0], META, 1n);
  assert.deepEqual(r?.map((x) => x.toLowerCase()), [KEY, W3].map((x) => x.toLowerCase()));
  assert.ok(urls.every((u) => !u.toLowerCase().includes(META.slice(2, 20))), 'the meta-address is never sent');
  globalThis.fetch = (async () => new Response('x', { status: 500 })) as typeof fetch;
  assert.equal(await registrantsOf(NETS[0], META, 1n), null, 'unreadable is null, not empty');
});
