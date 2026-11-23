/**
 * Unlinked Receipt: proof that one payment of X ETH reached a one-time (ERC-5564 stealth) address on a given day,
 * signed by the key of that one-time address over a handle the receiver chose. It never contains the receiver's main
 * wallet or the payer's address; anyone can check it against the chain.
 *
 * ONE shared file, no imports. Identical copies live in:
 *   client/src/lib/receipt-core.ts  (makes receipts, in /app/beta/)
 *   web/lib/receipt-core.ts         (checks receipts, on /receipt/)
 * Change both together; a client test fails when the two differ.
 *
 * The crypto (signature recovery) and the chain access are passed in, so this file runs anywhere.
 */

export const RECEIPT_VERSION = 1;

/** The canonical ERC-5564 Announcer and keccak256("Announcement(uint256,address,address,bytes,bytes)"). */
export const RECEIPT_ANNOUNCER = '0x55649e01b5df198d18d95b5cc5051630cfd45564';
export const ANNOUNCEMENT_TOPIC = '0x5f0eab8057630ba7676c49b4f21a0231414e79474595be8e4c432fbf6bf0f4e7';
/** ERC-5564 scheme 1 (secp256k1 with view tags) as the indexed schemeId topic: the only scheme a receipt can prove. */
export const RECEIPT_SCHEME_TOPIC = `0x${'0'.repeat(63)}1`;

export type ReceiptFields = {
  chainId: number;
  handle: string; // without the leading @
  oneTime: string; // the one-time address, lowercase 0x + 40 hex
  amountWei: bigint; // value of the payment transaction
  date: string; // YYYY-MM-DD, UTC day of the payment block
  paymentTx: string; // lowercase 0x + 64 hex: the plain ETH transfer to the one-time address
  announceTx: string; // lowercase 0x + 64 hex: the ERC-5564 announcement for the one-time address
};
export type Receipt = ReceiptFields & { signature: string };

const HEX40 = /^0x[0-9a-f]{40}$/;
const HEX64 = /^0x[0-9a-f]{64}$/;
const HEX130 = /^0x[0-9a-f]{130}$/;
const HANDLE = /^[A-Za-z0-9_.-]{1,40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** "@Sirius_x" or " sirius_x " -> "Sirius_x". Letters, digits, _ . - only, up to 40. Null when not usable. */
export function normalizeHandle(raw: string): string | null {
  const h = raw.trim().replace(/^@+/, '');
  return HANDLE.test(h) ? h : null;
}

/** Exact decimal ETH, no rounding: 1000000000000000n -> "0.001". */
export function formatEthExact(wei: bigint): string {
  if (wei < 0n) throw new Error('negative amount');
  const s = wei.toString().padStart(19, '0');
  const i = s.slice(0, -18).replace(/^0+(?=\d)/, '');
  const f = s.slice(-18).replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}

/** UTC day of a unix time in seconds: "2026-10-15". */
export function utcDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-10-15" -> "15 Oct 2026" (same everywhere, no locale). */
export function prettyDate(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1] ?? '?'} ${y}`;
}

export const CHAIN_NAMES: Record<number, string> = { 1: 'Ethereum', 11155111: 'Sepolia', 31337: 'Local chain' };

/** The exact text the one-time address signs (EIP-191 personal message). Frozen for v1. */
export function receiptMessage(f: ReceiptFields): string {
  return [
    'ephemeral unlinked receipt v1',
    `handle: @${f.handle}`,
    `received: ${formatEthExact(f.amountWei)} ETH`,
    `on: ${f.date} (UTC)`,
    `one-time address: ${f.oneTime.toLowerCase()}`,
    `payment tx: ${f.paymentTx.toLowerCase()}`,
    `announcement tx: ${f.announceTx.toLowerCase()}`,
    `chain id: ${f.chainId}`,
  ].join('\n');
}

/** Receipt -> URL fragment (no leading #). The fragment never reaches a server. */
export function encodeReceipt(r: Receipt): string {
  const p = new URLSearchParams();
  p.set('v', String(RECEIPT_VERSION));
  p.set('c', String(r.chainId));
  p.set('h', r.handle);
  p.set('a', r.oneTime.toLowerCase());
  p.set('w', r.amountWei.toString());
  p.set('d', r.date);
  p.set('t', r.paymentTx.toLowerCase());
  p.set('n', r.announceTx.toLowerCase());
  p.set('s', r.signature.toLowerCase());
  return p.toString();
}

export function receiptUrl(origin: string, r: Receipt): string {
  return `${origin.replace(/\/+$/, '')}/receipt/#${encodeReceipt(r)}`;
}

/** URL fragment -> Receipt, or a reason it is not one. Strict: every field must be present and well formed. */
export function decodeReceipt(fragment: string): Receipt | { error: string } {
  let p: URLSearchParams;
  try {
    p = new URLSearchParams(fragment.replace(/^#/, ''));
  } catch {
    return { error: 'Not a receipt link.' };
  }
  const g = (k: string) => (p.get(k) ?? '').trim();
  if (g('v') !== String(RECEIPT_VERSION)) return { error: 'Unknown receipt version.' };
  const chainId = /^\d{1,10}$/.test(g('c')) ? Number(g('c')) : NaN;
  const handle = normalizeHandle(g('h'));
  const oneTime = g('a').toLowerCase();
  const w = g('w');
  const date = g('d');
  const paymentTx = g('t').toLowerCase();
  const announceTx = g('n').toLowerCase();
  const signature = g('s').toLowerCase();
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return { error: 'The chain is missing.' };
  if (!handle) return { error: 'The handle is missing or not valid.' };
  if (!HEX40.test(oneTime)) return { error: 'The one-time address is not valid.' };
  if (!/^\d{1,40}$/.test(w) || BigInt(w) <= 0n) return { error: 'The amount is not valid.' };
  if (!DAY.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { error: 'The date is not valid.' };
  if (!HEX64.test(paymentTx) || !HEX64.test(announceTx)) return { error: 'A transaction hash is not valid.' };
  if (!HEX130.test(signature)) return { error: 'The signature is not valid.' };
  return { chainId, handle, oneTime, amountWei: BigInt(w), date, paymentTx, announceTx, signature };
}

export type ReceiptCheck = { id: 'sig' | 'chain' | 'paid' | 'date' | 'onetime'; ok: boolean; text: string };
export type ReceiptVerdict = { ok: boolean; checks: ReceiptCheck[] };
export type ReceiptDeps = {
  /** Address (any case) that signed `message` as an EIP-191 personal message. */
  recover: (message: string, signature: string) => Promise<string> | string;
  /** One JSON-RPC call to a node of the receipt's chain. Throws when the node cannot be reached. */
  rpc: (method: string, params: unknown[]) => Promise<unknown>;
};

type RpcTx = { to?: string | null; value?: string; blockNumber?: string | null } | null;
type RpcReceipt = { status?: string; logs?: { address?: string; topics?: string[] }[] } | null;
type RpcBlock = { timestamp?: string } | null;

const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

/**
 * Checks a receipt: the signature first (offline), then the chain. Network errors are thrown, not reported as
 * failed checks, so a page can say "could not reach the chain" instead of "not valid".
 */
export async function verifyReceipt(r: Receipt, deps: ReceiptDeps): Promise<ReceiptVerdict> {
  const checks: ReceiptCheck[] = [];
  let signer = '';
  try {
    signer = String(await deps.recover(receiptMessage(r), r.signature)).toLowerCase();
  } catch {
    signer = '';
  }
  const sigOk = signer === r.oneTime.toLowerCase();
  checks.push({
    id: 'sig',
    ok: sigOk,
    text: sigOk
      ? `Signed by the one-time address ${short(r.oneTime)} over the handle @${r.handle}`
      : 'The signature does not match the one-time address: the receipt was changed or made by someone else',
  });
  if (!sigOk) return { ok: false, checks };

  const name = CHAIN_NAMES[r.chainId] ?? `chain ${r.chainId}`;
  const chainHex = String(await deps.rpc('eth_chainId', []));
  const chainOk = /^0x[0-9a-fA-F]+$/.test(chainHex) && BigInt(chainHex) === BigInt(r.chainId);
  checks.push({ id: 'chain', ok: chainOk, text: chainOk ? `Read from ${name}` : `The node answered for another chain, not ${name}` });
  if (!chainOk) return { ok: false, checks };

  const tx = (await deps.rpc('eth_getTransactionByHash', [r.paymentTx])) as RpcTx;
  const rc = tx ? ((await deps.rpc('eth_getTransactionReceipt', [r.paymentTx])) as RpcReceipt) : null;
  let paid = '';
  if (!tx || !tx.blockNumber) paid = 'The payment transaction was not found on this chain';
  else if ((tx.to ?? '').toLowerCase() !== r.oneTime.toLowerCase()) paid = 'The transaction did not pay this one-time address';
  else if (BigInt(tx.value ?? '0x0') !== r.amountWei) paid = 'The amount does not match the payment';
  else if (!rc || rc.status !== '0x1') paid = 'The payment transaction failed';
  checks.push({
    id: 'paid',
    ok: !paid,
    text: paid || `${formatEthExact(r.amountWei)} ETH arrived at that address in a successful transaction`,
  });

  if (tx?.blockNumber) {
    const blk = (await deps.rpc('eth_getBlockByNumber', [tx.blockNumber, false])) as RpcBlock;
    const day = blk?.timestamp ? utcDate(Number(BigInt(blk.timestamp))) : '';
    const dateOk = day === r.date;
    checks.push({
      id: 'date',
      ok: dateOk,
      text: dateOk ? `The payment is from ${prettyDate(r.date)} (UTC)` : 'The date does not match the payment block',
    });
  }

  const ann = (await deps.rpc('eth_getTransactionReceipt', [r.announceTx])) as RpcReceipt;
  const want = `0x${'0'.repeat(24)}${r.oneTime.slice(2).toLowerCase()}`;
  const announced =
    !!ann &&
    ann.status === '0x1' &&
    (ann.logs ?? []).some(
      (l) =>
        (l.address ?? '').toLowerCase() === RECEIPT_ANNOUNCER &&
        (l.topics?.[0] ?? '').toLowerCase() === ANNOUNCEMENT_TOPIC &&
        (l.topics?.[1] ?? '').toLowerCase() === RECEIPT_SCHEME_TOPIC && // another scheme id is not an ERC-5564 scheme 1 one-time address (bug bounty, 5 Nov)
        (l.topics?.[2] ?? '').toLowerCase() === want,
    );
  checks.push({
    id: 'onetime',
    ok: announced,
    text: announced
      ? 'The address was announced as a one-time address under ERC-5564 (scheme 1)'
      : 'No ERC-5564 scheme 1 announcement for this address in the given transaction',
  });

  return { ok: checks.every((c) => c.ok), checks };
}
