// Bug bounty 31.10 (High): Send paid after an announcement that did not succeed. sendETH waited for the announcement
// but never checked the receipt: a reverted announcement, a replaced or cancelled one (the ephemeral key then exists
// only in the dropped transaction) or one without the Announcer's event for this one-time address was followed by the
// payment, so the ETH landed where the receiver's scan never looks. The Send card also saved the unfinished payment as
// soon as the announcement hash existed, and Finish payment paid without reading the announcement at all.
// Since this fix the payment is sent only when the receipt is for the announcement itself, succeeded and holds the
// Announcer's Announcement for this one-time address, caller, ephemeral key and metadata; Finish reads it again first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WaitForTransactionReceiptTimeoutError, type Hex } from 'viem';
import * as io from '../src/lib/io';
import { generateStealthAddress, metadataForETH } from '../src/lib/stealth';
import { ANN, ELSEWHERE, META, OTHER, PAY, PAYER, announcementLog, mockChain, mockWallet, otherLog, receipt, sentOf, type Sent } from './send-mocks';

const AMOUNT = 10n ** 15n;
type Step = { s: string; partial?: Partial<io.SendResult> };
type Announce = (sent: Sent, p: { hash: Hex; onReplaced?: (r: never) => void }) => Promise<unknown>;

/** One Send against the given announcement outcome; `events` keeps the order of the receipt wait and the steps. */
async function send(announce: Announce) {
  const { wallet, calls } = mockWallet();
  const events: string[] = [];
  const { client } = mockChain(calls, {
    announce: async (s, p) => {
      events.push('announcement wait');
      return announce(s, p as never);
    },
  });
  const steps: Step[] = [];
  let error: Error | null = null;
  let result: io.SendResult | undefined;
  try {
    result = await io.sendETH(wallet, client, PAYER, META, AMOUNT, (s, partial) => {
      steps.push({ s, partial: partial && { ...partial } });
      events.push(partial?.announced ? 'step announced' : 'step');
    });
  } catch (e) {
    error = e as Error;
  }
  return { calls, steps, events, error, result };
}

/** The Send card saves an unfinished payment only from a step marked announced (the check passed). */
const announcedSteps = (steps: Step[]) => steps.filter((x) => x.partial?.announced);

function refused(r: Awaited<ReturnType<typeof send>>, re?: RegExp) {
  assert.equal(r.calls.announce.length, 1, 'the announcement was asked for');
  assert.equal(r.calls.pay.length, 0, 'no payment call');
  assert.ok(r.error, 'sendETH stops with an error');
  assert.match(r.error.message, /No ETH was sent/);
  if (re) assert.match(r.error.message, re);
  assert.equal(announcedSteps(r.steps).length, 0, 'nothing is marked announced, so no unfinished payment is saved');
}

test('control: a confirmed announcement of this one-time address, then exactly one payment', async () => {
  let withOnReplaced = false;
  const r = await send(async (s, p) => {
    withOnReplaced = typeof p.onReplaced === 'function';
    return receipt(ANN, 'success', [otherLog, announcementLog(s)]);
  });
  assert.equal(r.error, null);
  assert.ok(withOnReplaced, 'waits for the announcement with onReplaced');
  const s = sentOf(r.calls);
  assert.equal(r.calls.pay.length, 1, 'pays once');
  assert.equal(r.calls.pay[0].to, s.stealthAddress);
  assert.equal(r.calls.pay[0].value, AMOUNT);
  const marked = announcedSteps(r.steps);
  assert.ok(marked.length > 0, 'the steps after the check are marked announced');
  assert.ok(r.events.indexOf('announcement wait') < r.events.indexOf('step announced'), 'marked only after the receipt was read');
  assert.equal(marked[0].partial?.ephemeralPublicKey, s.ephemeralPublicKey, 'the ephemeral key goes into the saved record');
  assert.equal(marked[0].partial?.metadata, s.metadata, 'the metadata goes into the saved record');
  assert.equal(r.result?.transferTx, PAY);
});

test('replaced announcement (onReplaced: replaced): no payment', async () => {
  const r = await send(async (s, p) => {
    const rep = receipt(OTHER, 'success', [announcementLog(s, { metadata: '0x00', tx: OTHER })]);
    p.onReplaced?.({ reason: 'replaced', replacedTransaction: { hash: ANN }, transaction: { hash: OTHER }, transactionReceipt: rep } as never);
    return rep;
  });
  refused(r, /replaced/i);
});

test('replaced announcement without onReplaced: a receipt for another transaction is refused', async () => {
  const r = await send(async (s) => receipt(OTHER, 'success', [announcementLog(s, { tx: OTHER })]));
  refused(r, /replaced/i);
});

test('cancelled announcement (onReplaced: cancelled): no payment', async () => {
  const r = await send(async (_s, p) => {
    const rep = receipt(OTHER, 'success', []);
    p.onReplaced?.({ reason: 'cancelled', replacedTransaction: { hash: ANN }, transaction: { hash: OTHER }, transactionReceipt: rep } as never);
    return rep;
  });
  refused(r, /cancelled/i);
});

test('reverted announcement (status reverted): no payment', async () => {
  const r = await send(async () => receipt(ANN, 'reverted', []));
  refused(r, /failed/i);
});

test('receipt without the Announcement log: no payment', async () => {
  const r = await send(async () => receipt(ANN, 'success', [otherLog]));
  refused(r);
});

test('Announcement log for another one-time address: no payment', async () => {
  const r = await send(async (s) => receipt(ANN, 'success', [announcementLog(s, { stealthAddress: ELSEWHERE })]));
  refused(r);
});

test('Announcement that does not match what was sent (caller, ephemeral key, metadata, emitter): no payment', async () => {
  const otherKey = generateStealthAddress(META).ephemeralPublicKey;
  for (const o of [{ caller: ELSEWHERE }, { ephemeralPublicKey: otherKey }, { metadata: '0x01' as Hex }, { emitter: ELSEWHERE }]) {
    const r = await send(async (s) => receipt(ANN, 'success', [announcementLog(s, o)]));
    refused(r);
  }
});

test('timeout while waiting for the announcement: no payment, and Finish does not pay it later either', async () => {
  const r = await send(async () => {
    throw new WaitForTransactionReceiptTimeoutError({ hash: ANN });
  });
  refused(r, /did not confirm/i);
  // the record 0.2.10 saved from the announcement hash alone: Finish reads the announcement, finds nothing, pays nothing
  const s = sentOf(r.calls);
  const { wallet, calls } = mockWallet();
  const { client } = mockChain(calls, {});
  const record = { ...s, announceTx: ANN, amountWei: AMOUNT.toString(), caller: PAYER };
  await assert.rejects(io.finishPayment(wallet, client, PAYER, record, () => {}), /No ETH was sent/);
  assert.equal(calls.pay.length, 0);
});

test('Finish payment reads the announcement receipt again, with the same check, before paying', async () => {
  const g = generateStealthAddress(META);
  const sent: Sent = { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: metadataForETH(g.viewTag, AMOUNT) };
  const record = { ...sent, announceTx: ANN, amountWei: AMOUNT.toString(), caller: PAYER };
  const cases: [string, unknown][] = [
    ['not on chain (dropped, replaced or cancelled)', undefined],
    ['reverted', receipt(ANN, 'reverted', [])],
    ['without the Announcement log', receipt(ANN, 'success', [otherLog])],
    ['log for another one-time address', receipt(ANN, 'success', [announcementLog(sent, { stealthAddress: ELSEWHERE })])],
    ['another ephemeral key', receipt(ANN, 'success', [announcementLog(sent, { ephemeralPublicKey: generateStealthAddress(META).ephemeralPublicKey })])],
  ];
  for (const [name, rcpt] of cases) {
    const { wallet, calls } = mockWallet();
    const { client } = mockChain(calls, { receipts: rcpt ? { [ANN]: rcpt } : {} });
    await assert.rejects(io.finishPayment(wallet, client, PAYER, record, () => {}), /No ETH was sent/, name);
    assert.equal(calls.pay.length, 0, name);
  }
  // a record saved by an older version has no ephemeral key or metadata to compare: it is not paid either
  {
    const { wallet, calls } = mockWallet();
    const { client } = mockChain(calls, { receipts: { [ANN]: receipt(ANN, 'success', [announcementLog(sent)]) } });
    const old = { stealthAddress: sent.stealthAddress, announceTx: ANN, amountWei: AMOUNT.toString() };
    await assert.rejects(io.finishPayment(wallet, client, PAYER, old, () => {}), /No ETH was sent/);
    assert.equal(calls.pay.length, 0);
  }
  // control: the announcement checks out and nothing was sent yet, so Finish pays once
  const { wallet, calls } = mockWallet();
  const { client, seen } = mockChain(calls, { receipts: { [ANN]: receipt(ANN, 'success', [announcementLog(sent)]) } });
  assert.equal(await io.finishPayment(wallet, client, PAYER, record, () => {}), PAY);
  assert.equal(calls.pay.length, 1);
  assert.ok(seen.reads.includes(`receipt ${ANN}`), 'the announcement receipt was read');
});
