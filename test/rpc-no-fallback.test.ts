// Bug bounty (Medium): the default RPC endpoint (publicnode) refuses some eth_getLogs queries without an address. The
// client's read transport was viem's fallback(RPC, wallet provider), so a refused read went on silently to the
// wallet's own RPC, with the list of the user's payment addresses in the topics. Since 0.2.10 every read that carries
// payment addresses goes through privateClientFor (the RPC of Settings, or the default, and nothing else), the funding
// pass asks a refused list again one address at a time, and what still fails ends in a clear "set an RPC in Settings".
// A local JSON-RPC server stands in for the endpoint; nothing leaves this machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { EIP1193Provider, Hex } from 'viem';
import { NETS } from '../src/lib/chains';
import { FUNDING_GAP, readFunding } from '../src/lib/funding';
import { fundingReaderFor, privateClientFor, publicClientFor, SET_RPC, withdrawETH, withdrawToken } from '../src/lib/io';

const A = '0x1111111111111111111111111111111111111111' as Hex;
const B = '0x2222222222222222222222222222222222222222' as Hex;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex;
const pad = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}` as Hex;
const net = NETS[0]; // mainnet, where the wallet fallback applied

let mode: 'no-address' | 'list' = 'no-address';
const seen: { method: string; params: unknown[] }[] = [];
let server: Server;
let url = '';
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const msgs = [JSON.parse(body)].flat() as { id: number; method: string; params: unknown[] }[];
      const out = msgs.map((m) => {
        seen.push({ method: m.method, params: m.params });
        if (m.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: m.id, result: '0x3e8' };
        if (m.method === 'eth_getBalance' || m.method === 'eth_getTransactionCount') return { jsonrpc: '2.0', id: m.id, result: '0x0' };
        if (m.method === 'eth_getLogs') {
          const q = (m.params[0] ?? {}) as { address?: string; topics?: unknown[] };
          const list = (q.topics ?? []).some((t) => Array.isArray(t) && t.length > 1 && t.every((x) => typeof x === 'string' && /^0x0{24}/.test(x)));
          // like the public endpoint: no address, no logs (mode no-address), or no list of addresses (mode list)
          if (!q.address && (mode === 'no-address' || list))
            return { jsonrpc: '2.0', id: m.id, error: { code: -32701, message: 'Please specify an address in your request' } };
          return { jsonrpc: '2.0', id: m.id, result: [] };
        }
        return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } };
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(JSON.parse(body)) ? out : out[0]));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
after(() => server.close());

/** A wallet provider that answers every read and records it: what the wallet's RPC would learn. */
function wallet() {
  const asked: { method: string; params: unknown }[] = [];
  const provider = {
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      asked.push({ method, params });
      if (method === 'eth_getLogs') return [];
      if (method === 'eth_chainId') return '0x1';
      return '0x0';
    },
  } as unknown as EIP1193Provider;
  return { provider, asked };
}
const listQuery = { fromBlock: 1n, toBlock: 1000n, topics: [TRANSFER, null, [pad(A), pad(B)]] as (Hex | Hex[] | null)[] };

test('verified (0.2.9 path): the fallback client sends a refused eth_getLogs with the payment addresses to the wallet', async () => {
  mode = 'no-address';
  const w = wallet();
  const client = publicClientFor(net, url, w.provider);
  const logs = await fundingReaderFor(client, null).getLogs(listQuery);
  assert.deepEqual(logs, [], 'the read "worked", through the wallet');
  const leaked = w.asked.filter((x) => x.method === 'eth_getLogs');
  assert.equal(leaked.length, 1, 'the wallet got the query');
  const text = JSON.stringify(leaked[0].params).toLowerCase();
  assert.ok(text.includes(pad(A).slice(26)) && text.includes(pad(B).slice(26)), 'with both payment addresses in it');
});

test('fixed: the private client never reaches the wallet; the refused read fails, and the funding pass says to set an RPC', async () => {
  mode = 'no-address';
  seen.length = 0;
  const client = privateClientFor(net, url);
  await assert.rejects(fundingReaderFor(client, null).getLogs(listQuery));
  const f = await readFunding(fundingReaderFor(client, null), [{ address: A, announcements: [] }, { address: B, announcements: [] }], { startBlock: 0n });
  for (const a of [A, B]) {
    assert.equal(f[a.toLowerCase()].gap, 'logs', a);
    assert.equal(f[a.toLowerCase()].payersKnown, false);
  }
  assert.match(FUNDING_GAP.logs, /Set an RPC in Settings/);
  assert.match(SET_RPC, /set an RPC in Settings/);
  // the endpoint saw the list first, then one address at a time
  const getLogs = seen.filter((x) => x.method === 'eth_getLogs').map((x) => (x.params[0] as { topics: unknown[] }).topics);
  assert.ok(getLogs.some((t) => Array.isArray(t[2]) && (t[2] as unknown[]).length === 2), 'the list');
  assert.ok(getLogs.some((t) => t[2] === pad(A)) && getLogs.some((t) => t[2] === pad(B)), 'each address alone');
});

test('fixed: an endpoint that only refuses lists of addresses is asked one address at a time, and the pass completes', async () => {
  mode = 'list';
  const client = privateClientFor(net, url);
  const f = await readFunding(fundingReaderFor(client, null), [{ address: A, announcements: [] }, { address: B, announcements: [] }], { startBlock: 0n });
  for (const a of [A, B]) assert.notEqual(f[a.toLowerCase()].gap, 'logs', a);
});

test('fixed: the withdrawal is sent without the wallet provider, and Receive reads through the private client', () => {
  assert.equal(withdrawETH.length, 5, 'withdrawETH(net, rpc, key, to, quote): no provider');
  assert.equal(withdrawToken.length, 5, 'withdrawToken(net, rpc, key, to, quote): no provider');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /const reads = useMemo\(\(\) => privateClientFor\(net, rpc\), \[net, rpc\]\);/);
  const receive = app.slice(app.indexOf('<Receive'), app.indexOf('/>', app.indexOf('<Receive')));
  assert.match(receive, /client=\{reads\}/, 'Receive (scan, funding, history, withdraw) gets the private client');
  for (const fn of ['fundingReaderFor(client', 'tokenReaderFor(client)', 'historyNodeFor(client)']) assert.ok(app.includes(fn), fn);
  assert.ok(!/withdraw(ETH|Token)\([^)]*provider/.test(app), 'no withdrawal through the wallet provider');
});
