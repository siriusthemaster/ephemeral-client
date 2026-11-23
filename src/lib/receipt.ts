// Making an Unlinked Receipt in the client: find the payment transaction, sign with the one-time address key.
// The key is the payment address key the client already derives for withdrawals; it stays in this tab.
import type { Hex, PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Net } from './chains';
import { receiptMessage, utcDate, type Receipt, type ReceiptFields } from './receipt-core';

export type Payment = { hash: Hex; value: bigint; blockNumber: bigint; timestamp: number };

/** Minimal chain reads used here, so tests can pass a fake client. */
export type ReceiptChain = Pick<PublicClient, 'getBlock' | 'getBlockNumber' | 'getTransaction' | 'getTransactionReceipt'>;

/**
 * Checks one transaction hash: a successful plain ETH transfer to the one-time address. Returns null otherwise.
 * Only direct transfers count, because that is what anyone can check on /receipt/ with a plain node.
 */
export async function confirmPayment(client: ReceiptChain, hash: Hex, oneTime: Hex): Promise<Payment | null> {
  const tx = await client.getTransaction({ hash }).catch(() => null);
  if (!tx || tx.blockNumber == null || !tx.to || tx.to.toLowerCase() !== oneTime.toLowerCase() || tx.value <= 0n) return null;
  const rc = await client.getTransactionReceipt({ hash }).catch(() => null);
  if (!rc || rc.status !== 'success') return null;
  const blk = await client.getBlock({ blockNumber: tx.blockNumber });
  return { hash, value: tx.value, blockNumber: tx.blockNumber, timestamp: Number(blk.timestamp) };
}

/** Blocks to look at for the payment, nearest first: the announcement block, the next 12, then 2 before. */
export function blockOrder(announceBlock: bigint, latest: bigint): bigint[] {
  const out: bigint[] = [];
  for (let i = 0n; i <= 12n; i++) if (announceBlock + i <= latest) out.push(announceBlock + i);
  for (let i = 1n; i <= 2n; i++) if (announceBlock - i >= 0n) out.push(announceBlock - i);
  return out;
}

type BsTx = { hash?: string; value?: string | null; to?: { hash?: string } | null; block_number?: number; block?: number };

/** Payment transactions to the address from Blockscout's public API, oldest first. Empty on any failure. */
async function fromExplorer(net: Net, oneTime: Hex, signal?: AbortSignal): Promise<Hex[]> {
  if (!net.blockscout) return [];
  try {
    const url = new URL(`${net.blockscout}/addresses/${oneTime}/transactions`);
    url.searchParams.set('filter', 'to');
    const res = await fetch(url.toString(), { headers: { accept: 'application/json' }, signal });
    if (!res.ok) return [];
    const j = (await res.json()) as { items?: BsTx[] };
    return (j.items ?? [])
      .filter((t) => t.hash && (t.to?.hash ?? '').toLowerCase() === oneTime.toLowerCase() && BigInt(t.value ?? '0') > 0n)
      .sort((a, b) => (a.block_number ?? a.block ?? 0) - (b.block_number ?? b.block ?? 0))
      .map((t) => t.hash as Hex);
  } catch {
    return [];
  }
}

/**
 * Finds the transaction that paid the one-time address. With `useExplorer` (Blockscout on in Settings) it asks the
 * explorer first; it always confirms on the node and falls back to reading the blocks around the announcement.
 */
export async function findPayment(
  client: ReceiptChain,
  net: Net,
  oneTime: Hex,
  announceBlock: bigint,
  useExplorer: boolean,
  signal?: AbortSignal,
): Promise<Payment | null> {
  if (useExplorer) {
    for (const h of (await fromExplorer(net, oneTime, signal)).slice(0, 5)) {
      const p = await confirmPayment(client, h, oneTime);
      if (p) return p;
    }
  }
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  for (const n of blockOrder(announceBlock, latest)) {
    if (signal?.aborted) return null;
    const blk = await client.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of blk.transactions) {
      if (typeof tx === 'string') continue;
      if (tx.to && tx.to.toLowerCase() === oneTime.toLowerCase() && tx.value > 0n) {
        const p = await confirmPayment(client, tx.hash, oneTime);
        if (p) return p;
      }
    }
  }
  return null;
}

/** Signs the receipt with the one-time address key. Refuses a key that does not belong to that address. */
export async function signReceipt(oneTimeKey: Hex, f: ReceiptFields): Promise<Receipt> {
  const acct = privateKeyToAccount(oneTimeKey);
  if (acct.address.toLowerCase() !== f.oneTime.toLowerCase()) throw new Error('This key does not belong to the one-time address');
  const signature = await acct.signMessage({ message: receiptMessage(f) });
  return { ...f, oneTime: f.oneTime.toLowerCase(), signature: signature.toLowerCase() };
}

/** Receipt fields for a confirmed payment. */
export function fieldsFor(chainId: number, handle: string, oneTime: Hex, announceTx: Hex, p: Payment): ReceiptFields {
  return {
    chainId,
    handle,
    oneTime: oneTime.toLowerCase(),
    amountWei: p.value,
    date: utcDate(p.timestamp),
    paymentTx: p.hash.toLowerCase(),
    announceTx: announceTx.toLowerCase(),
  };
}
