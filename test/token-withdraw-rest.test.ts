// Bug bounty 30.10 (client 0.2.11-beta), a token withdrawal and the ETH left over from its gas.
// F25: after the token transaction confirmed, the app sent the rest of the ETH on whatever happened to the token. A
// transfer that reverted, or a token whose transfer() returns false (confirms, moves nothing), left the token on the
// address with no gas to try again. F27: with two tokens on one address, the ETH went on after the first one, and the
// second was left without gas. Since 0.2.11 (io.ts withdrawTokenThenRest) the ETH follows only when the transfer
// succeeded and the token balance went down, and only after the last token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import * as io from '../src/lib/io';

const T1 = `0x${'a1'.repeat(32)}` as Hex;
const T2 = `0x${'b2'.repeat(32)}` as Hex;
const BEFORE = 1_000n;

/** The steps of one withdrawal, recorded. `token` decides what the token transfer does on chain. */
function steps(o: { token: 'ok' | 'reverted' | 'returns-false' | 'balance-unread'; others?: boolean | null | 'throws'; dust?: boolean }) {
  const did: string[] = [];
  const d = {
    sendToken: async () => {
      did.push('token');
      return T1;
    },
    waitFor: async (hash: Hex) => {
      did.push(`wait ${hash === T1 ? 'token' : 'eth'}`);
      return { status: (hash === T1 && o.token === 'reverted' ? 'reverted' : 'success') as 'success' | 'reverted' };
    },
    tokenBalance: async () => {
      if (o.token === 'balance-unread') throw new Error('rpc down');
      return o.token === 'ok' ? 0n : BEFORE;
    },
    otherTokens: async () => {
      if (o.others === 'throws') throw new Error('rpc down');
      return o.others === undefined ? false : o.others;
    },
    quoteRest: async () => ({ value: o.dust ? 10n : 5_000_000n, gas: 21_000n, maxFeePerGas: o.dust ? 1n : 10n, maxPriorityFeePerGas: 1n, balance: 0n }),
    sendRest: async () => {
      did.push('eth');
      return T2;
    },
    onStep: () => {},
    onMoved: () => did.push('moved'),
  };
  return { d, did };
}

test('F25: a token transfer that reverts stops there; the ETH for gas stays on the address', async () => {
  const { d, did } = steps({ token: 'reverted' });
  await assert.rejects(io.withdrawTokenThenRest(d, BEFORE), (e: unknown) => e instanceof io.TokenWithdrawStop && !e.moved && e.message === io.TOKEN_PROBLEM.reverted);
  assert.deepEqual(did, ['token', 'wait token']);
});

test('F25: a token whose transfer() returns false confirms but moves nothing: the ETH stays too', async () => {
  const { d, did } = steps({ token: 'returns-false' });
  await assert.rejects(io.withdrawTokenThenRest(d, BEFORE), (e: unknown) => e instanceof io.TokenWithdrawStop && !e.moved && /did not go down/.test(e.message));
  assert.ok(!did.includes('eth'));
  // a balance that cannot be read again: it may have moved (H3 must count it), and the ETH stays
  const u = steps({ token: 'balance-unread' });
  await assert.rejects(io.withdrawTokenThenRest(u.d, BEFORE), (e: unknown) => e instanceof io.TokenWithdrawStop && e.moved);
  assert.ok(!u.did.includes('eth'));
});

test('F27: while the address holds another token, the ETH stays for its gas; after the last one it follows', async () => {
  const two = steps({ token: 'ok', others: true });
  const r = await io.withdrawTokenThenRest(two.d, BEFORE);
  assert.deepEqual(r, { txs: [T1], rest: 'kept' });
  assert.deepEqual(two.did, ['token', 'wait token', 'moved']);
  // not known whether another token is left: keep the ETH (fail safe)
  for (const others of [null, 'throws'] as const) {
    const x = steps({ token: 'ok', others });
    assert.equal((await io.withdrawTokenThenRest(x.d, BEFORE)).rest, 'kept');
    assert.ok(!x.did.includes('eth'));
  }
  // the last token: the ETH left over goes to the same place
  const last = steps({ token: 'ok', others: false });
  assert.deepEqual(await io.withdrawTokenThenRest(last.d, BEFORE), { txs: [T1, T2], rest: 'sent' });
  assert.deepEqual(last.did, ['token', 'wait token', 'moved', 'eth', 'wait eth']);
  // nothing worth sending after the fee
  const dust = steps({ token: 'ok', others: false, dust: true });
  assert.equal((await io.withdrawTokenThenRest(dust.d, BEFORE)).rest, 'dust');
});

test('F25 and F27: the token Withdraw in the app goes through withdrawTokenThenRest', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /await withdrawTokenThenRest\(/);
  assert.match(app, /tokenBalance: \(\) => balanceOf\(token\)/);
  // the old sweep after any confirmed token transaction is gone
  assert.doesNotMatch(app, /sent = true;\s*\n\s*\/\/ whatever ETH is left goes to the same place/);
});
