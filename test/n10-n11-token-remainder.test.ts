// Bug bounty N10 and N11 (client 0.2.12-beta), both reported by Swaplane (EPH-14, EPH-15) on 3 Nov 2026, severity Low.
// N10: a token withdrawal that left part of the same token on the address (a fee on transfer, a balance that grew)
// still counted as done, and the ETH left over from gas was swept, so the rest could not be moved. Since 0.2.12 the ETH
// stays while any of the same token is left (rest `kept`).
// N11: the tokens that decide whether the ETH may go came from the scan; a token that arrived after Scan was not on
// the list. otherTokensLeft lists the candidates fresh right before the ETH would go, reads each balance again, and
// an unreadable list or balance keeps the ETH. Mocked steps, no node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Hex } from 'viem';
import * as io from '../src/lib/io';

const T1 = `0x${'a1'.repeat(32)}` as Hex;
const T2 = `0x${'b2'.repeat(32)}` as Hex;
const BEFORE = 1_000n;

function steps(after: bigint, others: () => Promise<boolean | null> = async () => false) {
  const did: string[] = [];
  const d: io.TokenWithdrawSteps = {
    sendToken: async () => (did.push('token'), T1),
    waitFor: async () => ({ status: 'success' }),
    tokenBalance: async () => after,
    otherTokens: others,
    quoteRest: async () => ({ value: 5_000_000n, gas: 21_000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n, balance: 0n }),
    sendRest: async () => (did.push('eth'), T2),
    onStep: () => {},
    onMoved: () => did.push('moved'),
  };
  return { d, did };
}

test('N10: part of the same token is still on the address after the transfer: the ETH stays', async () => {
  const x = steps(40n);
  assert.deepEqual(await io.withdrawTokenThenRest(x.d, BEFORE), { txs: [T1], rest: 'kept' });
  assert.deepEqual(x.did, ['token', 'moved'], 'no ETH sent');
});

test('N10 control: the whole token left and nothing else is held: the ETH follows', async () => {
  const x = steps(0n);
  assert.deepEqual(await io.withdrawTokenThenRest(x.d, BEFORE), { txs: [T1, T2], rest: 'sent' });
});

const A = '0x00000000000000000000000000000000000000a1' as Address;
const B = '0x00000000000000000000000000000000000000b2' as Address;
const C = '0x00000000000000000000000000000000000000c3' as Address;

test('N11: a token that arrived after Scan is on the fresh list, so the ETH stays for it', async () => {
  const bal: Record<string, bigint> = { [A.toLowerCase()]: 0n, [B.toLowerCase()]: 0n, [C.toLowerCase()]: 7n };
  // A is the token being withdrawn, B was in the scan, C arrived since
  const left = await io.otherTokensLeft(async () => [A, B, C], A, async (t) => bal[t.toLowerCase()]);
  assert.equal(left, true);
  // the list as the scan had it: C missing, which is how 0.2.11 swept the ETH
  assert.equal(await io.otherTokensLeft(async () => [A, B], A, async (t) => bal[t.toLowerCase()]), false);
  // the same token twice, in any letter case, is not "another" token
  assert.equal(await io.otherTokensLeft(async () => [A, A.toUpperCase().replace('0X', '0x') as Address], A, async () => 9n), false);
});

test('N11: an unreadable list or balance keeps the ETH; a balance above zero wins over an unreadable one', async () => {
  assert.equal(await io.otherTokensLeft(async () => null, A, async () => 0n), null);
  assert.equal(await io.otherTokensLeft(async () => { throw new Error('rpc'); }, A, async () => 0n), null);
  const read = async (t: Address) => {
    if (t === B) throw new Error('balanceOf reverted');
    return 0n;
  };
  assert.equal(await io.otherTokensLeft(async () => [A, B], A, read), null);
  assert.equal(await io.otherTokensLeft(async () => [A, B, C], A, async (t) => (t === C ? 1n : read(t))), true);
  // through withdrawTokenThenRest: null keeps the ETH
  const x = steps(0n, () => io.otherTokensLeft(async () => [A, B], A, read));
  assert.equal((await io.withdrawTokenThenRest(x.d, BEFORE)).rest, 'kept');
  assert.ok(!x.did.includes('eth'));
});
