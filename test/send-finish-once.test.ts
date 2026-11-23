// Bug bounty 31.10 (Low): Finish payment could send the full amount again after the first payment was already mined,
// because the payment hash was not kept: the unfinished payment record still said "not paid" while the payment was
// waiting to confirm, and after a reload or an error the card offered Finish. Since this fix the payment hash is handed
// to the Send card as soon as the wallet returns it, and before Finish is offered (and again before it pays) the app
// checks that transaction (mined or pending) and the one-time address (balance, sent transactions). Finish is offered
// only when nothing was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import * as io from '../src/lib/io';
import { generateStealthAddress, metadataForETH } from '../src/lib/stealth';
import { ANN, META, PAY, PAYER, announcementLog, mockChain, mockWallet, receipt, type Sent } from './send-mocks';

const AMOUNT = 10n ** 15n;
const g = generateStealthAddress(META);
const sent: Sent = { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: metadataForETH(g.viewTag, AMOUNT) };
const record = { ...sent, announceTx: ANN, amountWei: AMOUNT.toString(), caller: PAYER };
const announced = { [ANN]: receipt(ANN, 'success', [announcementLog(sent)]) };

/** Finish must not be offered, and Finish itself must refuse to pay. */
async function notOffered(o: Parameters<typeof mockChain>[1], p: typeof record & { transferTx?: Hex }, why: string) {
  const { wallet, calls } = mockWallet();
  const { client } = mockChain(calls, o);
  const c = await io.checkFinish(client, p);
  assert.equal(c.offer, false, 'Finish is not offered');
  assert.equal(c.offer ? '' : c.why, why);
  await assert.rejects(io.finishPayment(wallet, client, PAYER, p, () => {}));
  assert.equal(calls.pay.length, 0, 'no second payment');
}

test('the payment hash reaches the Send card as soon as the wallet returns it, before it confirms', async () => {
  let release = () => {};
  const payWait = new Promise<void>((r) => (release = r));
  const { wallet, calls } = mockWallet();
  const { client } = mockChain(calls, { announce: async (s) => receipt(ANN, 'success', [announcementLog(s)]), payWait });
  const hashes: (Hex | undefined)[] = [];
  const done = io.sendETH(wallet, client, PAYER, META, AMOUNT, (_s, partial) => hashes.push(partial?.transferTx));
  try {
    for (let i = 0; i < 100 && calls.pay.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.pay.length, 1, 'the payment was sent');
    assert.ok(hashes.includes(PAY), 'the payment hash was handed over while the payment is still waiting to confirm');
  } finally {
    release();
  }
  assert.equal((await done).transferTx, PAY);
});

test('a recorded payment hash that is mined: Finish is not offered', async () => {
  // balance 0 and nonce 0 on purpose: the receiver may have withdrawn already; the hash alone must stop it
  await notOffered({ receipts: { ...announced, [PAY]: receipt(PAY, 'success', []) } }, { ...record, transferTx: PAY }, 'paid');
});

test('a recorded payment hash that is pending: Finish is not offered', async () => {
  await notOffered({ receipts: announced, txs: { [PAY]: { hash: PAY, blockNumber: null } } }, { ...record, transferTx: PAY }, 'pending');
});

test('a recorded payment hash the network does not show yet: Finish is not offered', async () => {
  // a wallet that sends through a private mempool: the payment can still confirm, so paying again is not offered
  await notOffered({ receipts: announced }, { ...record, transferTx: PAY }, 'unseen');
});

test('ETH already on the one-time address: Finish is not offered', async () => {
  await notOffered({ receipts: announced, balance: 1n }, record, 'funded');
});

test('the one-time address already sent a transaction (paid and withdrawn): Finish is not offered', async () => {
  await notOffered({ receipts: announced, nonce: 1 }, record, 'funded');
});

test('a read that fails: Finish is not offered', async () => {
  await notOffered({ receipts: announced, balance: new Error('network down') }, record, 'unread');
});

test('nothing sent: Finish is offered, pays once and hands the payment hash over', async () => {
  const { wallet, calls } = mockWallet();
  const { client, seen } = mockChain(calls, { receipts: announced });
  assert.deepEqual(await io.checkFinish(client, record), { offer: true });
  const hashes: (Hex | undefined)[] = [];
  assert.equal(await io.finishPayment(wallet, client, PAYER, record, (_s, tx) => hashes.push(tx)), PAY);
  assert.equal(calls.pay.length, 1, 'pays once');
  assert.equal(calls.pay[0].to, sent.stealthAddress);
  assert.equal(calls.pay[0].value, AMOUNT);
  assert.ok(hashes.includes(PAY), 'the hash is handed over before the payment confirms');
  assert.ok(seen.reads.includes('balance') && seen.reads.includes('nonce'), 'balance and sent transactions were read');
});
