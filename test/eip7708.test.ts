// D9 (Glamsterdam scanner): EIP-7708 ETH transfer logs, read from Sepolia after Glamsterdam (6 Oct 2026), and what
// they change for the collector check (H3). The fixture holds real Sepolia data read on 22 Oct 2026: every ERC-5564
// announcement since the fork block and every EIP-7708 log to or from those stealth addresses. The numbers on
// /docs/research/glamsterdam/ come from these tests.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Hex } from 'viem';
import {
  GLAMSTERDAM,
  SEPOLIA_GLAMSTERDAM_BLOCK,
  SYSTEM_ADDRESS,
  TRANSFER_TOPIC,
  ethFlows,
  ethTransferQueries,
  ethTransfers,
  glamsterdamActive,
  isEthTransferLog,
  parseEthTransfer,
  type RawLog,
} from '../src/lib/eip7708';
import { loadWithdrawalHistory, type RpcLog, type TokenLogCheck } from '../src/lib/history';
import { destinationsFromHistory, withdrawChecks, type GuardInput } from '../src/lib/guards';
import { NETS } from '../src/lib/chains';

type Fixture = {
  chainId: number;
  forkBlock: number;
  forkTime: number;
  lastAnnouncementBlock: number;
  announcements: { blockNumber: number; transactionHash: string; schemeId: number; stealthAddress: string; caller: string }[];
  ethLogs: RawLog[];
  receipts: { transactionHash: string; from: string; to: string; gasUsed: string; what: string }[];
};
const fx = JSON.parse(readFileSync(new URL('./fixtures/sepolia-glamsterdam.json', import.meta.url), 'utf8')) as Fixture;
const stealth = fx.announcements.map((a) => a.stealthAddress);
const ETH = 10n ** 18n;
const topic = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;

test('fixture: 19 Sepolia announcements since the Glamsterdam fork block, 14 EIP-7708 logs, all ETH transfers', () => {
  assert.equal(fx.chainId, 11155111);
  assert.equal(BigInt(fx.forkBlock), SEPOLIA_GLAMSTERDAM_BLOCK);
  assert.equal(fx.forkTime, GLAMSTERDAM.sepolia);
  assert.equal(fx.announcements.length, 19);
  assert.ok(fx.announcements.every((a) => a.schemeId === 1 && a.blockNumber >= fx.forkBlock));
  assert.equal(new Set(stealth).size, 19, 'one stealth address per announcement');
  assert.equal(fx.ethLogs.length, 14);
  assert.ok(fx.ethLogs.every(isEthTransferLog));
  assert.equal(ethTransfers(fx.ethLogs).length, 14);
});

test('Sepolia: 6 of 19 stealth addresses got ETH, 5 sent ETH out in 8 transfers, 5 of those sent some back to a payer', () => {
  const flows = ethFlows(ethTransfers(fx.ethLogs), stealth);
  assert.equal(flows.length, 19);
  const paid = flows.filter((f) => f.ins > 0);
  const out = flows.filter((f) => f.outs > 0);
  assert.equal(paid.length, 6);
  assert.equal(out.length, 5);
  assert.equal(out.reduce((n, f) => n + f.outs, 0), 8);
  assert.equal(paid.reduce((s, f) => s + f.received, 0n), (4112n * ETH) / 10_000n); // 0.4112 ETH
  assert.equal(flows.filter((f) => f.backToPayer).length, 5);
  // one payment went back in full (less gas) to the address that paid it, which also sent the announcement
  const callerOf = (a: string) => fx.announcements.find((x) => x.stealthAddress === a)!.caller.toLowerCase();
  const back = flows.filter((f) => f.backToPayer && f.payers.includes(callerOf(f.address) as Hex));
  assert.equal(back.length, 1);
  assert.deepEqual(back[0].destinations, [callerOf(back[0].address)]);
  assert.equal(back[0].received - back[0].sent, 630_000n, 'all of it, less 21,000 gas at 30 wei');
  // the other four were paid by one contract (not the announcement caller) and sent part of it back there
  const viaContract = flows.filter((f) => f.backToPayer && f !== back[0]);
  assert.equal(viaContract.length, 4);
  assert.deepEqual([...new Set(viaContract.map((f) => f.payers[0]))], ['0xbbac4703cbb70e3e685ea89585f3de4b3bfb9b01']);
  assert.ok(viaContract.every((f) => f.sent < f.received));
  assert.equal(viaContract.filter((f) => f.destinations.length === 2).length, 3, 'three of them also paid a fresh address');
});

test('Sepolia gas: an ETH payment straight to a new stealth address used 204,600 gas, a transfer out 21,000', () => {
  const toNew = fx.receipts.filter((r) => r.what.includes('new stealth address'));
  assert.equal(toNew.length, 2);
  assert.ok(toNew.every((r) => BigInt(r.gasUsed) === 204_600n));
  assert.ok(toNew.every((r) => stealth.includes(r.to)));
  const outR = fx.receipts.find((r) => r.what.includes('sent out'))!;
  assert.equal(BigInt(outR.gasUsed), 21_000n);
  // each receipt is one of the fixture's EIP-7708 transfers
  const txs = new Set(ethTransfers(fx.ethLogs).map((t) => t.tx));
  assert.ok(fx.receipts.every((r) => txs.has(r.transactionHash)));
});

test('two eth_getLogs filters read ETH in and out for all 19 addresses at once, per block range', () => {
  const q = ethTransferQueries(stealth);
  assert.equal(q.length, 2);
  assert.deepEqual(q.map((x) => x.direction), ['in', 'out']);
  assert.ok(q.every((x) => x.address === SYSTEM_ADDRESS && x.topics[0] === TRANSFER_TOPIC));
  assert.equal(q[0].topics[1], null);
  assert.equal((q[0].topics[2] as Hex[]).length, 19);
  assert.equal((q[1].topics[1] as Hex[]).length, 19);
  assert.equal((q[1].topics[1] as Hex[])[0], topic(stealth[0]));
  // batches of 100 by default, invalid and repeated addresses skipped
  const many = Array.from({ length: 250 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
  assert.equal(ethTransferQueries(many).length, 6);
  assert.equal(ethTransferQueries([...stealth, stealth[0].toUpperCase().replace('0X', '0x'), 'nope', '0x12']).length, 2);
  assert.equal(ethTransferQueries([]).length, 0);
  assert.equal(ethTransferQueries(stealth, 10).length, 4);
});

test('only SYSTEM_ADDRESS logs are ETH: a token with the same topics, an ERC-721 Transfer, a removed log are not', () => {
  const real = fx.ethLogs[0];
  assert.ok(isEthTransferLog(real));
  const e = parseEthTransfer(real)!;
  assert.equal(e.value, ETH / 10n);
  assert.equal(e.from, '0xbbac4703cbb70e3e685ea89585f3de4b3bfb9b01');
  assert.equal(e.to, stealth[0]);
  assert.equal(e.blockNumber, 0xb570d4n);
  assert.equal(e.logIndex, 0xed);
  const token = { ...real, address: '0x1111111111111111111111111111111111111111' };
  assert.equal(isEthTransferLog(token), false, 'any contract can emit Transfer with these topics');
  assert.equal(parseEthTransfer(token), null);
  assert.equal(isEthTransferLog({ ...real, topics: [...real.topics!, topic('0x' + '0'.repeat(39) + '7')] }), false);
  assert.equal(isEthTransferLog({ ...real, removed: true }), false);
  assert.equal(isEthTransferLog({ ...real, data: null }), false);
  assert.equal(isEthTransferLog({ ...real, address: null }), false);
  assert.equal(isEthTransferLog({ ...real, topics: [real.topics![0], 'junk', real.topics![2]] }), false);
  assert.equal(ethTransfers([real, real, token]).length, 1, 'the same log twice counts once');
});

test('Glamsterdam is active on Sepolia from 6 Oct 2026 13:53:36 UTC, not scheduled on mainnet', () => {
  const t = GLAMSTERDAM.sepolia!;
  assert.equal(new Date(t * 1000).toISOString(), '2026-10-06T13:53:36.000Z');
  assert.equal(glamsterdamActive('sepolia', t - 1), false);
  assert.equal(glamsterdamActive('sepolia', t), true);
  assert.equal(glamsterdamActive('hoodi', t), false);
  assert.equal(glamsterdamActive('mainnet', 4_000_000_000), false);
  assert.equal(glamsterdamActive('local', 4_000_000_000), false);
  assert.equal(glamsterdamActive('sepolia', Number.NaN), false);
});

// ---- H3 on a Glamsterdam chain -------------------------------------------------------------------------------
// Before 0.2.6 the node check counted every Transfer log from a payment address that the explorer's token list lacked
// as a missing token transfer. On Sepolia since 6 Oct every ETH withdrawal logs such a Transfer from SYSTEM_ADDRESS,
// so H3 said "history incomplete" after any ETH withdrawal. Now those logs are ETH withdrawals read from the node.

const net = NETS.find((n) => n.key === 'sepolia')!;
const S = '0x2717826b53c8952697e55fcf1fb7da4aefe3ca50' as Hex; // Sepolia stealth address, two ETH withdrawals
const S2 = '0x2222222222222222222222222222222222222222' as Hex; // another payment of the same user, withdrawn now
const POOL = '0xbbac4703cbb70e3e685ea89585f3de4b3bfb9b01';
const FRESH = '0x61dd7bdb473e5203cd0bf66795f52574f5e84276';
const KEY = '0x7777777777777777777777777777777777777777' as Hex;
const PAYER = '0x8888888888888888888888888888888888888888' as Hex;
const INCOMPLETE = 'H3: history incomplete. Past withdrawals could not be read, so this destination cannot be confirmed as unused.';
const COLLECTED = 'H3: you already sent another payment to this address. Collecting payments in one place links them.';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Blockscout: S's transactions as `txs`, no token transfers. */
function explorer(txs: { to: string; value: string; raw_input?: string }[]) {
  globalThis.fetch = (async (u: string) => {
    const p = new URL(u).pathname.toLowerCase();
    if (p.endsWith(`/addresses/${S.toLowerCase()}/transactions`))
      return json({ items: txs.map((t) => ({ from: { hash: S }, to: { hash: t.to }, value: t.value, raw_input: t.raw_input })), next_page_params: null });
    return json({ items: [], next_page_params: null });
  }) as typeof fetch;
}
/** The node: every log whose topic1 (from) matches the query, as eth_getLogs without an address filter returns them. */
const node = (logs: RpcLog[]): TokenLogCheck => ({
  node: {
    getCode: async () => '0x', // an address without code (0.2.11)
    blockNumber: async () => 12_000_000n,
    getLogs: async (q) => logs.filter((l) => (l.topics ?? [])[1]?.toLowerCase() === (q.topics[1] ?? '').toLowerCase()),
  },
  fromBlock: SEPOLIA_GLAMSTERDAM_BLOCK,
});
const sLogs = fx.ethLogs.filter((l) => (l.topics ?? []).some((t) => t === topic(S))) as RpcLog[];
const h3For = (destination: string, used: Hex[], complete: boolean) => {
  const g: GuardInput = {
    destination,
    stealthAddress: S2,
    walletAddress: KEY,
    payer: PAYER,
    payerKnown: true,
    ownStealthAddresses: [S, S2],
    usedDestinations: used,
    historyComplete: complete,
    receivedAt: 0,
    isToken: false,
    hasGas: true,
    now: 10 * 3600_000,
  };
  return withdrawChecks(g).find((c) => c.id === 'H3')!;
};

test('H3 on Sepolia: ETH withdrawals logged by EIP-7708 no longer make the history incomplete', async () => {
  assert.equal(sLogs.length, 3, 'one ETH in, two ETH out');
  // as two plain ETH sends: the EIP-7708 logs alone never make the history incomplete
  explorer([
    { to: POOL, value: '20000000000000000', raw_input: '0x' },
    { to: FRESH, value: '50000000000000000', raw_input: '0x' },
  ]);
  const r = await loadWithdrawalHistory(net, [S], undefined, { [S]: 2 }, node(sLogs), [S]);
  assert.equal(r.ok, true);
  const used = destinationsFromHistory([S, S2], r.history);
  assert.deepEqual(used.sort(), [POOL, FRESH].sort());
  assert.equal(h3For(FRESH, used, r.ok).text, COLLECTED);
  // On chain the send to POOL is a contract call (selector 0xc87dd78f with 0.02 ETH, tx 0x5d067ae1..., read 31.10
  // through the Etherscan API). Since 0.2.10 such a call makes the history incomplete; both destinations still count.
  explorer([
    { to: POOL, value: '20000000000000000', raw_input: `0xc87dd78f${'00'.repeat(32)}` },
    { to: FRESH, value: '50000000000000000', raw_input: '0x' },
  ]);
  const real = await loadWithdrawalHistory(net, [S], undefined, { [S]: 2 }, node(sLogs), [S]);
  assert.equal(real.ok, false, 'the value-bearing call to POOL cannot be followed');
  assert.deepEqual(destinationsFromHistory([S, S2], real.history).sort(), [POOL, FRESH].sort());
  assert.equal(h3For(FRESH, destinationsFromHistory([S, S2], real.history), real.ok).text, COLLECTED);
});

test('H3 on Sepolia: ETH a contract call moved out (no transaction of its own in the explorer) is still seen', async () => {
  explorer([]); // the explorer lists no ETH transaction from S, as for ETH sent by a contract call
  const r = await loadWithdrawalHistory(net, [S], undefined, { [S]: 0 }, node(sLogs), [S]);
  assert.equal(r.ok, true);
  const used = destinationsFromHistory([S, S2], r.history);
  assert.deepEqual(used.sort(), [POOL, FRESH].sort(), 'both destinations come from the node logs alone');
  const h3 = h3For(POOL, used, r.ok);
  assert.equal(h3.level, 'warn');
  assert.equal(h3.text, COLLECTED);
});

test('H3 on Sepolia: a token Transfer the explorer lacks, or a malformed system log, still means incomplete', async () => {
  explorer([]);
  const fake: RpcLog = { ...sLogs[1], address: '0x1111111111111111111111111111111111111111' }; // a token, not ETH
  const r1 = await loadWithdrawalHistory(net, [S], undefined, { [S]: 0 }, node([fake]), [S]);
  assert.equal(r1.ok, false);
  assert.equal(h3For(FRESH, destinationsFromHistory([S, S2], r1.history), r1.ok).text, INCOMPLETE);
  const broken: RpcLog = { ...sLogs[1], data: null }; // from SYSTEM_ADDRESS but not a valid EIP-7708 log
  const r2 = await loadWithdrawalHistory(net, [S], undefined, { [S]: 0 }, node([broken]), [S]);
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.history, []);
});
