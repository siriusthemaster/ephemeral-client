// A withdrawal whose gas cannot be estimated is not signed with a guessed gas limit. The ETH for gas on a token payment
// cannot be topped up without a link (H5), so a transaction that is bound to fail must not spend it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, custom, type Address, type Hex, type PublicClient } from 'viem';
import { mainnet } from 'viem/chains';
import * as io from '../src/lib/io';

const S = '0x00000000000000000000000000000000000000a1' as Address;
const DEST = '0x00000000000000000000000000000000000000d1' as Address;
const TOKEN = '0x00000000000000000000000000000000000000c1' as Address;
const BAL = 10n ** 16n;
const hex = (n: bigint) => `0x${n.toString(16)}` as Hex;

/** A real viem client over a mocked node. `estimate` answers or throws for eth_estimateGas. */
function node(estimate: () => Hex, code: () => Hex = () => '0x') {
  return createPublicClient({
    chain: mainnet,
    transport: custom(
      {
        request: async ({ method }: { method: string }) => {
          if (method === 'eth_estimateGas') return estimate();
          if (method === 'eth_getCode') return code();
          if (method === 'eth_getBalance') return hex(BAL);
          if (method === 'eth_call') return `0x${(500n).toString(16).padStart(64, '0')}`;
          if (method === 'eth_maxPriorityFeePerGas') return hex(1n);
          if (method === 'eth_getBlockByNumber') return { number: '0x1', baseFeePerGas: hex(10n ** 9n), transactions: [] };
          throw new Error(`unexpected ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  }) as unknown as PublicClient;
}
const revert = (): never => {
  throw Object.assign(new Error('execution reverted: paused'), { code: 3, data: '0x' });
};
const down = (): never => {
  throw new Error('rpc down');
};
const says = (m: string) => (e: unknown) => e instanceof Error && e.message === m;

test('token: a transfer the token refuses gets no quote', async () => {
  await assert.rejects(io.quoteWithdrawToken(node(revert), S, TOKEN, DEST), says(io.GAS_PROBLEM.token));
});

test('token: an estimate the RPC does not answer gets no quote either', async () => {
  await assert.rejects(io.quoteWithdrawToken(node(down), S, TOKEN, DEST), says(io.GAS_PROBLEM.token));
});

test('token control: a good estimate is used with 20% headroom', async () => {
  const q = await io.quoteWithdrawToken(node(() => hex(200_000n)), S, TOKEN, DEST);
  assert.equal(q.gas, 240_000n);
  assert.equal(q.amount, 500n);
});

test('ETH: a contract destination whose estimate fails gets no quote', async () => {
  await assert.rejects(io.quoteWithdrawETH(node(revert, () => '0x60006000fd'), S, DEST), says(io.GAS_PROBLEM.eth));
});

test('ETH control: an address without code keeps the exact 21,000 when the estimate fails', async () => {
  assert.equal((await io.quoteWithdrawETH(node(down), S, DEST)).gas, 21_000n);
});

test('ETH control: a contract that accepts ETH is quoted with its estimate', async () => {
  assert.equal((await io.quoteWithdrawETH(node(() => hex(27_000n), () => '0x6000'), S, DEST)).gas, 27_000n);
});

test('the messages fit in the 240 characters the app shows', () => {
  for (const m of Object.values(io.GAS_PROBLEM)) assert.ok(m.length <= 240, `${m.length} characters`);
});
