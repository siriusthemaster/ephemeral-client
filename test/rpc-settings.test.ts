// Discord bug report 10 Dec 2026: Settings saved an invalid custom RPC silently and "Find my payments" then failed
// with a generic HTTP error. The endpoint is now checked (URL, then eth_chainId) before it is saved. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeRpc, rpcUrlProblem, usableStoredRpc } from '../src/lib/rpccheck';

const answer = (body: any, status = 200) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => (typeof body === 'function' ? body() : body) });

test('URL check: empty is the default, https and local http are fine, the rest is refused with a reason', () => {
  assert.equal(rpcUrlProblem(''), null);
  assert.equal(rpcUrlProblem('https://ethereum-rpc.publicnode.com'), null);
  assert.equal(rpcUrlProblem('http://localhost:8545'), null);
  assert.equal(rpcUrlProblem('http://127.0.0.1:8545'), null);
  assert.match(rpcUrlProblem('not a url') ?? '', /spaces/);
  assert.match(rpcUrlProblem('ethereum-rpc.publicnode.com') ?? '', /not a valid URL/);
  assert.match(rpcUrlProblem('http://node.example/rpc') ?? '', /https/);
  assert.match(rpcUrlProblem('ftp://node.example') ?? '', /https/);
  assert.match(rpcUrlProblem('javascript:alert(1)') ?? '', /https/);
});

test('probe: the right chain id passes, a wrong chain id is named', async () => {
  assert.equal(await probeRpc('https://n.example', 1, 'Ethereum', answer({ jsonrpc: '2.0', id: 1, result: '0x1' })), null);
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', answer({ result: '0xaa36a7' }))) ?? '', /chain 11155111, not Ethereum \(chain 1\)/);
});

test('probe: HTTP errors, JSON-RPC errors, non JSON and no answer all give a sentence and save nothing', async () => {
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', answer({}, 401))) ?? '', /HTTP 401/);
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', answer({ error: { message: 'method not found' } }))) ?? '', /returned an error/);
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', answer(() => { throw new SyntaxError('bad json'); }))) ?? '', /did not answer with JSON-RPC/);
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', answer({ result: null }))) ?? '', /did not return a chain id/);
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', async () => { throw new TypeError('Failed to fetch'); })) ?? '', /Could not reach/);
  const hang = (_u: string, i: any) => new Promise<any>((_, rej) => i.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  assert.match((await probeRpc('https://n.example', 1, 'Ethereum', hang, 50)) ?? '', /did not answer within/);
  for (const m of [await probeRpc('https://n.example', 1, 'Ethereum', answer({}, 500)), await probeRpc('https://n.example', 1, 'Ethereum', answer({ result: '0x2' }))]) assert.match(m ?? '', /Nothing was saved/);
});

test('probe: an invalid URL is refused before any request', async () => {
  let calls = 0;
  const f = async () => { calls++; return { ok: true, status: 200, json: async () => ({ result: '0x1' }) }; };
  assert.match((await probeRpc('nope', 1, 'Ethereum', f)) ?? '', /not a valid URL/);
  assert.equal(calls, 0);
});

test('an invalid endpoint saved by an older version is ignored on load', () => {
  assert.equal(usableStoredRpc('garbage'), '');
  assert.equal(usableStoredRpc(' https://n.example '), 'https://n.example');
  assert.equal(usableStoredRpc(''), '');
});
