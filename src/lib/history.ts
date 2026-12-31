// Past withdrawals from our own stealth addresses, read from public chain history (Blockscout's public API), so the
// collector check (H3) survives reloads and other devices. Nothing is stored: the list is rebuilt each time.
import type { Hex } from 'viem';
import { pageItems } from './announcements';
import type { Net } from './chains';
import { parseEthTransfer } from './eip7708';

export type Transfer = { from: string; to: string };

/** A raw log as eth_getLogs returns it (viem's formatted logs fit too). */
export type RpcLog = {
  address?: string | null; // the emitter; SYSTEM_ADDRESS marks an EIP-7708 ETH transfer (Glamsterdam), not a token
  data?: string | null;
  transactionHash?: string | null;
  logIndex?: string | number | null;
  topics?: readonly (string | null)[];
  removed?: boolean;
};
/** One eth_getLogs call: logs with these topics in [fromBlock, toBlock] (both inclusive); null = any value. */
export type LogFetcher = (q: { fromBlock: bigint; toBlock: bigint; topics: (Hex | null)[] }) => Promise<RpcLog[]>;
/**
 * The node the token transfers are read from directly, not through the explorer. Injectable, so tests need no node.
 * `getCode` (0.2.11): contract code at an address (empty = none), for a send to a contract and a payment address
 * that has code itself (an EIP-7702 delegation or a smart account).
 */
export type NodeReader = { getLogs: LogFetcher; blockNumber: () => Promise<bigint>; getCode: (address: Hex, block?: bigint) => Promise<string | null | undefined> };
/** Code at an address: '0x' = none, null = could not be read. */
type CodeOf = (address: string, block?: bigint) => Promise<string | null>;
const hasCode = (c: string) => /^0x([0-9a-f]{2})+$/i.test(c);
/**
 * Token transfers sent from each address, read straight from the node: ERC-20 (and ERC-721) Transfer logs and, since
 * 0.2.10, ERC-1155 TransferSingle and TransferBatch logs with `from` = the address, from its first payment block (or
 * `fromBlock`) to the latest block, in ranges of `chunk` blocks.
 */
export type TokenLogCheck = {
  node: NodeReader;
  fromBlock: bigint; // start for an address without an entry in `firstBlock`
  firstBlock?: Record<string, bigint>; // lowercase address -> block of its first payment
  chunk?: bigint; // blocks per eth_getLogs call (default 10,000); halved while the node refuses a range
};

type Ref = { hash?: string } | null | undefined;
type BsTx = { hash?: string | null; from?: Ref; to?: Ref; value?: string | null; raw_input?: string | null; block_number?: number | string | null };
type BsTokenTransfer = {
  from?: Ref;
  to?: Ref;
  transaction_hash?: string | null;
  tx_hash?: string | null; // older Blockscout versions
  log_index?: string | number | null;
};
type Page<T> = { items?: T[]; next_page_params?: Record<string, string | number | null> | null };

const PAGES = 4; // 50 items a page; a payment address rarely sends more than a few transactions
const CONCURRENCY = 3;
const TIMEOUT_MS = 15_000;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex; // Transfer(address,address,uint256)
// ERC-1155: TransferSingle(operator, from, to, id, value) and TransferBatch(operator, from, to, ids, values); `from` is topic 2
export const TRANSFER_SINGLE_TOPIC = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62' as Hex;
export const TRANSFER_BATCH_TOPIC = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb' as Hex;
const CHUNK = 10_000n;
const MIN_CHUNK = 500n;

class Failed extends Error {}

/** One Blockscout GET. Retries on rate limits, server errors and network errors. 404 = Blockscout has never seen it. */
async function get<T>(url: URL, signal?: AbortSignal): Promise<T | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new Failed('aborted');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(url.toString(), {
        headers: { accept: 'application/json' },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: ctrl.signal,
      });
      if (res.status === 404) return null;
      if (res.ok) return (await res.json()) as T;
      if (res.status !== 429 && res.status < 500) throw new Failed(`http-${res.status}`);
    } catch (e) {
      if (e instanceof Failed) throw e;
      if (signal?.aborted) throw new Failed('aborted');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
  throw new Failed('unreachable');
}

async function pages<T>(base: string, path: string, signal?: AbortSignal): Promise<T[]> {
  const out: T[] = [];
  let next: Page<T>['next_page_params'] = undefined;
  for (let p = 0; p < PAGES; p++) {
    const url = new URL(base + path);
    url.searchParams.set('filter', 'from');
    for (const [k, v] of Object.entries(next ?? {})) if (v !== null && v !== undefined) url.searchParams.set(k, String(v));
    const page = await get<Page<T>>(url, signal);
    // an empty answer in the middle of the list is not its end (0.2.19, bug bounty #6): the history is not complete
    if (!page) {
      if (p === 0) break;
      throw new Failed('page');
    }
    out.push(...pageItems(page)); // a cut list throws: the history is not complete
    next = page.next_page_params;
    if (!next) return out;
  }
  // more pages than read: a cut list is never a complete history (0.2.19, bug bounty #6)
  if (next) throw new Failed('pages');
  return out;
}

/** Identifies one log: transaction hash and log index (hex or decimal), or transaction hash and recipient. */
const logKey = (tx: string, index: string | number | null | undefined) =>
  index === null || index === undefined || index === '' ? null : `${tx.toLowerCase()}:${Number(index)}`;
const toKey = (tx: string, to: string) => `${tx.toLowerCase()}>${to.toLowerCase()}`;
const topicAddress = (t: string) => `0x${t.slice(-40)}`.toLowerCase();

/** ERC-20 transfer(address,uint256) and transferFrom(address,address,uint256). */
export const ERC20_TRANSFER = '0xa9059cbb';
export const ERC20_TRANSFER_FROM = '0x23b872dd';

/**
 * The token recipient of a call `sender` signed, read from its calldata alone: `to` of transfer(to, amount), or of
 * transferFrom(from, to, amount) when `from` is the sender. A token that emits no Transfer log, or one with non-indexed
 * arguments, still leaves this calldata. null = the call cannot be attributed: no calldata, another selector, too
 * short, an address word with dirty high bytes, or transferFrom of someone else's tokens.
 */
export function tokenCallRecipient(sender: string, input: unknown): string | null {
  if (typeof input !== 'string' || typeof sender !== 'string') return null;
  const s = input.toLowerCase();
  if (!/^0x([0-9a-f]{2})*$/.test(s)) return null;
  const word = (i: number) => s.slice(10 + i * 64, 10 + (i + 1) * 64);
  const addr = (w: string) => (/^0{24}[0-9a-f]{40}$/.test(w) ? `0x${w.slice(24)}` : null);
  const words = (s.length - 10) / 64;
  const selector = s.slice(0, 10);
  if (selector === ERC20_TRANSFER && words >= 2) return addr(word(0));
  if (selector === ERC20_TRANSFER_FROM && words >= 3) {
    const from = addr(word(0));
    return from !== null && from === sender.toLowerCase() ? addr(word(1)) : null;
  }
  return null;
}

/** Everything one address sent: ETH with a value, token transfers, and the recipient of each token transfer it signed
 *  (read from the calldata, so a token without a standard Transfer log counts too). `txCount` = transactions it signed,
 *  as indexed. `indexed` identifies each token transfer the explorer has (see logKey/toKey), to compare with the node's
 *  logs. `unattributed` counts its zero-value calls that are not such a transfer, its ETH sends that carry calldata (a
 *  contract call: where the ETH went cannot be read from it) or create a contract (no `to`), and every transaction
 *  whose input could not be read (0.2.10). */
async function sentBy(
  base: string,
  address: Hex,
  signal?: AbortSignal,
  codeOf?: CodeOf,
): Promise<{ out: Transfer[]; txCount: number; indexed: Set<string>; unattributed: number }> {
  const out: Transfer[] = [];
  const indexed = new Set<string>();
  const txs = await pages<BsTx>(base, `/addresses/${address}/transactions`, signal);
  const own = (t: BsTx) => (t.from?.hash ?? '').toLowerCase() === address.toLowerCase();
  const txCount = txs.filter(own).length;
  const calls: BsTx[] = [];
  const sends: BsTx[] = []; // signed by the address and moved ETH: a plain transfer only without calldata (0.2.10)
  for (const t of txs) {
    const to = t.to?.hash;
    const moved = !!t.value && t.value !== '0';
    if (to && t.from?.hash && moved) out.push({ from: t.from.hash, to });
    if (!own(t)) continue;
    if (moved) sends.push(t);
    else calls.push(t); // moved no ETH: what it did is read from its calldata below
  }
  // the calldata of a transaction: from the list, else from /transactions/<hash>; null = could not be read
  const inputOf = async (t: BsTx): Promise<string | null> => {
    if (typeof t.raw_input === 'string') return t.raw_input;
    if (typeof t.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t.hash)) return null;
    const full = await get<BsTx>(new URL(`${base}/transactions/${t.hash}`), signal).catch(() => null);
    return typeof full?.raw_input === 'string' ? full.raw_input : null;
  };
  const transfers = await pages<BsTokenTransfer>(base, `/addresses/${address}/token-transfers`, signal);
  for (const t of transfers) {
    const to = t.to?.hash;
    if (to && t.from?.hash) out.push({ from: t.from.hash, to });
    const tx = t.transaction_hash ?? t.tx_hash;
    if (!tx) continue;
    const k = logKey(tx, t.log_index);
    if (k) indexed.add(k);
    else if (to) indexed.add(toKey(tx, to)); // no log index from this explorer version: match on transaction + recipient
  }
  // Every zero-value call must be a token transfer we can attribute (0.2.8): transfer or transferFrom from this address
  // adds its recipient even when the token logged nothing; anything else makes the history incomplete.
  let unattributed = 0;
  // An ETH send is a transfer to `to` only when it carries no calldata (0.2.10). With calldata it is a contract call (a
  // swap router, a bridge, a multicall) and the final recipient of the ETH cannot be read from it; a contract creation
  // (no `to`) that carries ETH has no recipient at all. Either one makes the history incomplete, like an unread input.
  // A plain send (no calldata) to an address with code (0.2.11) is not a transfer to that address either: a contract
  // can pass the ETH on in its receive function (a forwarder, a splitter, a delegated EOA), and where it went cannot be
  // read from the send. The recipient still counts; code that cannot be read counts as code.
  for (const t of sends) {
    if (!t.to?.hash) {
      unattributed++;
      continue;
    }
    const input = await inputOf(t);
    if (input === null || (input !== '' && input.toLowerCase() !== '0x')) unattributed++;
    else {
      const code = codeOf ? await codeOf(t.to.hash) : null;
      // the code it had when the ETH arrived counts too: an EIP-7702 delegation that forwarded the ETH can be cleared
      // later (bug bounty 8 Nov). A node without that old state cannot answer; then the code now decides.
      const at = typeof t.block_number === 'number' || (typeof t.block_number === 'string' && /^\d+$/.test(t.block_number)) ? BigInt(t.block_number) : null;
      const then = codeOf && at !== null && code !== null && !hasCode(code) ? await codeOf(t.to.hash, at) : null;
      if (then !== null && hasCode(then)) unattributed++;
      else if (code === null || hasCode(code)) unattributed++;
    }
  }
  const addOut = (from: string, to: string) => {
    if (!out.some((o) => o.from.toLowerCase() === from.toLowerCase() && o.to.toLowerCase() === to.toLowerCase())) out.push({ from, to });
  };
  for (const t of calls) {
    const input = await inputOf(t);
    if (!t.to?.hash || input === null) {
      unattributed++;
      continue;
    }
    // a zero-value plain transaction (no calldata) still names a destination (0.2.18, bug bounty 11 Nov): sending one
    // to an address links the two in public history, so it counts as a past destination for H3 and H5
    if (input === '' || input.toLowerCase() === '0x') {
      addOut(t.from!.hash!, t.to.hash);
      continue;
    }
    const to = tokenCallRecipient(address, input);
    if (to === null) {
      unattributed++;
      continue;
    }
    addOut(t.from!.hash!, to);
  }
  return { out, txCount, indexed, unattributed };
}

/** eth_getLogs over [from, to] in ranges of `chunk` blocks. A refused range (too many blocks or results for this node,
 *  or a transient error) is retried at half the size, down to MIN_CHUNK; then the read fails. */
async function logsInRange(getLogs: LogFetcher, topics: (Hex | null)[], from: bigint, to: bigint, chunk: bigint, signal?: AbortSignal) {
  const logs: RpcLog[] = [];
  let size = chunk > 0n ? chunk : CHUNK;
  for (let start = from; start <= to; ) {
    if (signal?.aborted) throw new Failed('aborted');
    const end = start + size - 1n < to ? start + size - 1n : to;
    try {
      logs.push(...(await getLogs({ fromBlock: start, toBlock: end, topics })));
      start = end + 1n;
    } catch {
      if (size <= MIN_CHUNK) throw new Failed('logs');
      size = size / 2n > MIN_CHUNK ? size / 2n : MIN_CHUNK;
    }
  }
  return logs;
}

/**
 * Token transfers the node shows `address` sent, up to `latest`, that are not among the explorer's `indexed` ones
 * (`missing`), and the ETH it sent according to EIP-7708 logs (`eth`). ERC-20 and ERC-721 Transfer (`from` = topic 1,
 * recipient = topic 2) and, since 0.2.10, ERC-1155 TransferSingle and TransferBatch (`from` = topic 2, recipient =
 * topic 3): an ERC-1155 move by an approved operator does not use the address's nonce. On a Glamsterdam chain the
 * Transfer topic also comes from SYSTEM_ADDRESS for every ETH transfer, including ETH a contract call moved out. Those
 * are no token transfers the explorer could miss: they are taken straight from the node as withdrawals, so H3 sees
 * them even when the explorer lists no transaction for them.
 */
async function unindexedTokenTransfers(
  check: TokenLogCheck,
  address: Hex,
  latest: bigint,
  indexed: Set<string>,
  signal?: AbortSignal,
): Promise<{ missing: number; eth: Transfer[] }> {
  const from = check.firstBlock?.[address.toLowerCase()] ?? check.fromBlock;
  if (from > latest) return { missing: 0, eth: [] };
  const me = address.toLowerCase();
  const padded = `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}` as Hex;
  const kinds: { topics: (Hex | null)[]; fromAt: number; toAt: number }[] = [
    { topics: [TRANSFER_TOPIC, padded], fromAt: 1, toAt: 2 },
    { topics: [TRANSFER_SINGLE_TOPIC, null, padded], fromAt: 2, toAt: 3 },
    { topics: [TRANSFER_BATCH_TOPIC, null, padded], fromAt: 2, toAt: 3 },
  ];
  let missing = 0;
  const eth: Transfer[] = [];
  for (const kind of kinds) {
    const logs = await logsInRange(check.node.getLogs, kind.topics, from, latest, check.chunk ?? CHUNK, signal);
    for (const l of logs) {
      if (kind.topics[0] === TRANSFER_TOPIC) {
        const sent = parseEthTransfer(l);
        if (sent) {
          if (sent.from === me) eth.push({ from: sent.from, to: sent.to }); // EIP-7708: ETH, not a token
          continue;
        }
      }
      const topics = l.topics ?? [];
      const fromTopic = topics[kind.fromAt];
      if (l.removed || (topics[0] ?? '').toLowerCase() !== kind.topics[0] || !fromTopic || topicAddress(fromTopic) !== me)
        continue; // not a transfer from this address (or dropped by a reorg)
      const tx = l.transactionHash;
      const k = tx ? logKey(tx, l.logIndex) : null;
      const toTopic = topics[kind.toAt];
      const seen = !!tx && ((k !== null && indexed.has(k)) || (!!toTopic && indexed.has(toKey(tx, topicAddress(toTopic)))));
      if (!seen) missing++;
    }
  }
  return { missing, eth };
}

/** A NodeReader over plain JSON-RPC (fetch), for callers without a client library. */
export function jsonRpcNode(url: string): NodeReader {
  let id = 0;
  const call = async (method: string, params: unknown[]) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Failed(`rpc-http-${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error || body.result === undefined) throw new Failed(`rpc: ${body.error?.message ?? 'no result'}`);
    return body.result;
  };
  const hex = (n: bigint) => `0x${n.toString(16)}`;
  return {
    blockNumber: async () => BigInt((await call('eth_blockNumber', [])) as string),
    getLogs: async (q) =>
      (await call('eth_getLogs', [{ fromBlock: hex(q.fromBlock), toBlock: hex(q.toBlock), topics: q.topics }])) as RpcLog[],
    getCode: async (address, block) => (await call('eth_getCode', [address, block === undefined ? 'latest' : `0x${block.toString(16)}`])) as string,
  };
}

/** What the client could confirm about a token before it offers Withdraw for it (0.2.8). null = could not be read. */
export type TokenCheck = { hasCode: boolean | null; standardTransfer: boolean | null };
/** The node calls the token check needs. Injectable, so tests need no node. */
export type TokenReader = {
  getCode: (address: Hex) => Promise<string | null | undefined>;
  getLogs: (q: { address: Hex; fromBlock: bigint; toBlock: bigint; topics: (Hex | null)[] }) => Promise<RpcLog[]>;
  blockNumber: () => Promise<bigint>;
};
const TOKEN_WINDOW = 7_200n; // about one day of blocks on each side of the payment's announcement
const ADDRESS_TOPIC = /^0x0{24}[0-9a-f]{40}$/;

/** A standard ERC-20 Transfer log of `token` to `holder`: emitted by the token, three topics, amount as one data word. */
function isStandardTransferTo(l: RpcLog, token: string, holder: string): boolean {
  const t = (l.topics ?? []).map((x) => (typeof x === 'string' ? x.toLowerCase() : ''));
  return (
    !l.removed &&
    (l.address ?? '').toLowerCase() === token.toLowerCase() &&
    t.length === 3 &&
    t[0] === TRANSFER_TOPIC &&
    ADDRESS_TOPIC.test(t[1]) &&
    ADDRESS_TOPIC.test(t[2]) &&
    topicAddress(t[2]) === holder.toLowerCase() &&
    typeof l.data === 'string' &&
    /^0x[0-9a-f]{64}$/i.test(l.data)
  );
}

/**
 * Checks a token before Withdraw is offered for it: contract code at the token address (eth_getCode not empty), and a
 * standard Transfer log for the token's move to `holder` within about a day of the payment's announcement block
 * (`near`). A token without that log is unknown or non-standard: its transfers may be invisible to the explorer and to
 * the node check, so H3 cannot rely on the history for it. Anything unreadable stays null (fail safe: not confirmed).
 */
export async function checkToken(reader: TokenReader, token: Hex, holder: Hex, near: bigint, signal?: AbortSignal): Promise<TokenCheck> {
  let hasCode: boolean | null;
  try {
    const code = await reader.getCode(token);
    hasCode = typeof code === 'string' && /^0x([0-9a-f]{2})+$/i.test(code);
  } catch {
    hasCode = null;
  }
  if (hasCode !== true) return { hasCode, standardTransfer: hasCode === false ? false : null };
  try {
    const head = await reader.blockNumber();
    const from = near > TOKEN_WINDOW ? near - TOKEN_WINDOW : 0n;
    const to = near + TOKEN_WINDOW < head ? near + TOKEN_WINDOW : head;
    if (from > to) return { hasCode, standardTransfer: null };
    const padded = `0x${'0'.repeat(24)}${holder.slice(2).toLowerCase()}` as Hex;
    const fetchRange: LogFetcher = (q) =>
      reader.getLogs({ address: token, fromBlock: q.fromBlock, toBlock: q.toBlock, topics: [TRANSFER_TOPIC, null, padded] });
    const logs = await logsInRange(fetchRange, [], from, to, CHUNK, signal);
    return { hasCode, standardTransfer: logs.some((l) => isStandardTransferTo(l, token, holder)) };
  } catch {
    return { hasCode, standardTransfer: null };
  }
}

/**
 * The payment addresses whose past withdrawals H3 must read: every one that holds or ever held a payment, nonce 0
 * included. A nonce of 0 does not mean nothing left the address: a token can be moved out without the address signing
 * a transaction (permit, transferWithAuthorization, a relayer the sender or a third party pays for). Only an ETH payment
 * that never arrived (`unpaid`: no balance and nothing ever sent) is left out. Unique, in first seen order.
 */
export function historyAddresses(rows: { stealthAddress: Hex; unpaid?: boolean }[]): Hex[] {
  const seen = new Set<string>();
  const out: Hex[] = [];
  for (const r of rows) {
    const k = typeof r?.stealthAddress === 'string' ? r.stealthAddress.toLowerCase() : '';
    if (!/^0x[0-9a-f]{40}$/.test(k) || r.unpaid === true || seen.has(k)) continue;
    seen.add(k);
    out.push(r.stealthAddress);
  }
  return out;
}

/**
 * The on-chain nonces by lowercase address, from a map whose keys may be in any case (lowercase, checksummed).
 * A value that is not a non-negative safe integer (a failed read such as -1, NaN, a string) is no nonce: the address
 * maps to null. Two keys for one address: any unusable value makes it null, else the larger nonce counts (stricter).
 */
function nonceMap(sentCount: Record<string, number> | null | undefined): Map<string, number | null> {
  const out = new Map<string, number | null>();
  if (!sentCount || typeof sentCount !== 'object') return out;
  for (const [k, v] of Object.entries(sentCount)) {
    const key = k.toLowerCase();
    const prev = out.get(key);
    const usable = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    if (!usable || prev === null) out.set(key, null);
    else if (prev === undefined || v > prev) out.set(key, v);
  }
  return out;
}

/**
 * Reads where the given addresses sent funds. `ok` is false when any address could not be read (or the network has
 * no Blockscout), when a payment address of `payments` (the caller's addresses that hold or held a payment) is not
 * among `addresses` (its history was never read, so nothing can be confirmed as unused; an empty `addresses` with
 * payments is therefore not ok), and also when the explorer is behind the chain, checked two ways:
 * - `sentCount` (the on-chain nonce from RPC) says an address signed more transactions than the explorer has indexed.
 *   It is required: it maps every address of `addresses` to its nonce, keys in any case. An address without a usable
 *   entry (missing, a failed read, not a non-negative integer) cannot be checked against the chain, so `ok` is false
 *   (fail safe: an ETH withdrawal the explorer has not indexed yet is only caught here);
 * - `tokenLogs`: the node's Transfer logs from an address include one the explorer's token transfers do not. That
 *   catches what the nonce cannot: a token transfer not indexed yet although its transaction is, and a token transfer
 *   relayed for the address (permit, transferWithAuthorization), which does not use its nonce.
 * Without `tokenLogs`, or when the node cannot be read, token transfers cannot be confirmed and `ok` is false (fail safe).
 * On a Glamsterdam chain the node's logs also show every ETH transfer out of an address (EIP-7708); those go straight
 * into `history`, so an ETH withdrawal made through a contract call counts for H3 too.
 * Every transaction an address signed that moved no ETH (a contract call) is read from its calldata (0.2.8): ERC-20
 * transfer, or transferFrom from that address, adds the recipient even when the token emitted no Transfer log or one
 * with non-indexed arguments. Any other call, or one whose input cannot be read, makes `ok` false. So does an ETH send
 * with calldata (a contract call, whose final recipient cannot be read) and an ETH send that creates a contract (0.2.10).
 * `history` then holds whatever did load.
 */
export async function loadWithdrawalHistory(
  net: Net,
  addresses: Hex[],
  signal?: AbortSignal,
  sentCount?: Record<string, number>,
  tokenLogs?: TokenLogCheck,
  payments?: Hex[],
): Promise<{ history: Transfer[]; ok: boolean }> {
  const asked = new Set(addresses.map((a) => a.toLowerCase()));
  const nonces = nonceMap(sentCount);
  // a payment address left out of the query is unread history: fail safe, never "unused"
  const unread = (payments ?? []).some((p) => typeof p !== 'string' || !asked.has(p.toLowerCase()));
  if (!addresses.length) return { history: [], ok: !unread };
  const base = net.blockscout;
  if (!base) return { history: [], ok: false };
  const history: Transfer[] = [];
  let ok = true;
  if (!tokenLogs) ok = false;
  // contract code from the node, read once per address (0.2.11); null = could not be read
  const codes = new Map<string, Promise<string | null>>();
  const codeOf: CodeOf = (x, block) => {
    const k = `${x.toLowerCase()}@${block ?? 'latest'}`;
    if (!codes.has(k))
      codes.set(
        k,
        tokenLogs && typeof tokenLogs.node.getCode === 'function'
          ? tokenLogs.node
              .getCode(x.toLowerCase() as Hex, block)
              .then((c) => (typeof c === 'string' ? c : c === undefined ? '0x' : null)) // viem answers undefined for no code; null or an error is unread (bug bounty 8 Nov)
              .catch(() => null)
          : Promise.resolve(null),
      );
    return codes.get(k)!;
  };
  const queue = [...addresses];
  const worker = async () => {
    while (queue.length) {
      const a = queue.shift()!;
      try {
        const r = await sentBy(base, a, signal, codeOf);
        history.push(...r.out);
        if (r.unattributed > 0) ok = false; // a call we cannot read as a token transfer: it may have sent funds anywhere
        const expected = nonces.get(a.toLowerCase());
        // no usable nonce: the explorer cannot be checked against the chain, so the history is incomplete (fail safe)
        if (expected === undefined || expected === null) ok = false;
        else if (r.txCount < expected) ok = false; // explorer lags the chain: history incomplete
        // A payment address with code (0.2.11), an EIP-7702 delegation or a smart account: its code can send ETH in a
        // call a relayer pays for, with no transaction of its own and no log, so its history cannot be complete.
        const own = await codeOf(a);
        if (own === null || hasCode(own)) ok = false;
        if (tokenLogs) {
          // the node's head, read after the explorer answered (0.2.11): a transfer that landed while the explorer was
          // asked is then on the node's side of the check, and missing from the explorer's (history incomplete)
          const latest = await tokenLogs.node.blockNumber().catch(() => null);
          if (latest === null) ok = false;
          else {
            const node = await unindexedTokenTransfers(tokenLogs, a, latest, r.indexed, signal);
            history.push(...node.eth); // ETH withdrawals the node logged (EIP-7708), contract calls included
            if (node.missing > 0) ok = false; // a token transfer on chain is missing from the explorer: history incomplete
          }
        }
      } catch {
        ok = false;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, addresses.length) }, worker));
  return { history, ok: ok && !unread && !signal?.aborted };
}
