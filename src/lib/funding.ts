// What reached a payment address and who sent it, read from the chain (0.2.9).
// An ERC-5564 announcement is a claim anyone can make. Its caller is whoever called the Announcer (a relayer, a router,
// a stranger), its metadata may be short (no asset, no amount) or false, and a later announcement for the same address
// can claim any asset and amount. So the asset, the amount shown as sent and the payers H2 compares against come from
// the chain here: the transactions that sent ETH to the address and the Transfer logs to it. Metadata is only compared
// with that evidence, never shown as fact. Everything is read through an injectable reader, so tests need no network.
import type { Hex } from 'viem';
import { CutList, pageItems, type Announcement } from './announcements';
import { SYSTEM_ADDRESS, TRANSFER_TOPIC, parseEthTransfer } from './eip7708';
import { blockOrder } from './receipt';
import type { ParsedMetadata } from './stealth';

/** One announcement that points to one of our payment addresses, with its parsed metadata. */
export type Hit = Announcement & { metaParsed: ParsedMetadata };

/** ETH that reached the address. */
export type EthIn = {
  tx: Hex;
  from: Hex; // who sent the ETH: the transaction sender, or the contract for an internal transfer
  txFrom: Hex | null; // sender of the transaction that carried it (null = not read)
  value: bigint;
  blockNumber: bigint | null;
  direct: boolean; // a plain transaction to the address, the kind /receipt/ can check
};

/**
 * A token log to the address: ERC-20 Transfer (three topics), ERC-721 Transfer (four topics), or, since 0.2.10, an
 * ERC-1155 TransferSingle or TransferBatch (operator, from and to in topics 1 to 3).
 */
export type TokenIn = {
  token: Hex; // the contract that emitted the log
  from: Hex; // topic 1 of a Transfer, topic 2 (from) of an ERC-1155 log
  operator?: Hex; // ERC-1155 only: topic 1, the address that moved it (the owner or an approved operator)
  txFrom: Hex | null; // sender of the transaction that carried it (null = not read)
  tx: Hex;
  logIndex: number | null;
  blockNumber: bigint | null;
  value: bigint | null; // the amount of a standard ERC-20 log, else null
  kind: 'erc20' | 'erc721' | 'erc1155';
  standard: boolean; // ERC-20 shape: three topics and the amount as one data word
};

export type HeldToken = { token: Hex; balance: bigint | null; fromLog: boolean };

/** Why the payers of an address are not fully known. */
export type FundingGap = 'unread' | 'logs' | 'range' | 'sender' | 'eth' | 'spent' | 'token' | 'nothing';
export const FUNDING_GAP: Record<FundingGap, string> = {
  unread: 'the chain could not be read',
  logs: 'your RPC endpoint did not answer the token log query this check needs (eth_getLogs without an address, also asked one address at a time). Set an RPC in Settings that answers it',
  range:
    'your RPC endpoint answers eth_getLogs for only a short block range at a time, so reading every token sent to this address since the Announcer went live would take thousands of requests. Set an RPC in Settings that answers wide eth_getLogs ranges (your own node, or a provider without a range cap), or turn on Blockscout where the network has it',
  sender: 'the sender of a transaction that paid it could not be read',
  eth: 'part of the ETH on it came from a transaction this app could not find',
  spent:
    'it has already sent a transaction, and what reached it and what left it do not add up to its balance yet. That needs Blockscout on (Settings), and Blockscout can be a few minutes behind the chain: try again shortly',
  token: 'a token on it arrived without a Transfer log this app can read',
  nothing: 'nothing that arrived at it could be found',
};

export type Funding = {
  eth: EthIn[];
  tokens: TokenIn[];
  /** Every ERC-20 candidate (from Transfer logs to the address, or claimed by an announcement) and its balance. */
  held: HeldToken[];
  balance: bigint | null; // ETH, null = not read
  nonce: number | null; // transactions the address signed, null = not read
  /**
   * Every address read from the chain that sent value to this address (the sender of each ETH transfer and of each
   * Transfer log, the operator and the sender of each ERC-1155 log, and the sender of the transaction that carried
   * it), plus the caller and the sender of every announcement for it. Lowercase, unique. H2 compares the destination
   * against all of them.
   */
  payers: Hex[];
  /**
   * The addresses in `payers` known only as the caller or the sender of an announcement for this address: they moved
   * nothing to it (0.2.20, bug bounty 17 Nov). H2 still blocks them, with a text that says they announced it.
   * readFunding always sets it; optional for callers that build a Funding by hand.
   */
  announcers?: Hex[];
  /** True only when every source of what the address received was found and its sender read (fail closed). */
  payersKnown: boolean;
  gap: FundingGap | null;
  /**
   * True when ETH or a token reached the address from a contract, so whoever controls or funded it is not on the chain
   * this app reads (0.2.12, bug bounty N02: ETH on a call that did not bring it; 0.2.19: a token a contract sent, and ETH
   * matched by the balance alone; 0.2.20: any ETH a contract sent). H2 then blocks (0.2.19).
   */
  viaContract: boolean;
  /** True when the ETH balance and the Transfer logs to the address were read: what arrived is known. */
  assetsRead: boolean;
};

export type FundingTx = { from: string; to?: string | null; value: bigint; blockNumber?: bigint | null; nonce?: number | null };
/** A mined transaction's receipt: its status, what it cost its sender (gas used times the price paid, blob gas too) and its logs. */
export type FundingReceipt = { success: boolean; fee: bigint; logs: FundLog[] };
/** A token transfer to the address an explorer lists, at any block (0.2.11). */
export type ExplorerToken = { tx: Hex; blockNumber: bigint | null };
/** Incoming ETH an explorer lists for an address: plain transactions to it, and internal transfers to it. */
export type ExplorerIn = { tx: Hex; from: string; value: bigint; internal: boolean };
/** A log as eth_getLogs returns it (viem's formatted logs fit too). */
export type FundLog = {
  address?: string | null;
  topics?: readonly (string | null)[];
  data?: string | null;
  blockNumber?: string | number | bigint | null;
  transactionHash?: string | null;
  logIndex?: string | number | null;
  removed?: boolean;
};

/** The chain reads behind readFunding. Injectable, so tests need no node. */
export type FundingReader = {
  head: () => Promise<bigint>;
  balance: (address: Hex) => Promise<bigint>;
  nonce: (address: Hex) => Promise<number>;
  /** eth_getLogs over [fromBlock, toBlock]; a topic position may be one value, a list (any of them) or null (any). */
  getLogs: (q: { fromBlock: bigint; toBlock: bigint; topics: (Hex | Hex[] | null)[] }) => Promise<FundLog[]>;
  tx: (hash: Hex) => Promise<FundingTx | null>;
  /** Receipt status: true = success, false = reverted, null = unknown. */
  succeeded: (hash: Hex) => Promise<boolean | null>;
  /** The transactions of one block. */
  blockTxs: (n: bigint) => Promise<{ hash: string; from: string; to?: string | null; value: bigint }[]>;
  tokenBalance: (token: Hex, holder: Hex) => Promise<bigint>;
  /** Incoming ETH from an explorer. Left out = no explorer (Blockscout off); a throw = could not be read. */
  explorer?: ((address: Hex, signal?: AbortSignal) => Promise<ExplorerIn[]>) | null;
  /**
   * The hashes of the transactions the address signed, from an explorer (0.2.11). Once an address has sent anything,
   * what reached it is known only when everything in and out adds up to its balance exactly. Left out or a throw =
   * not read, and the payers of a spent address stay unknown.
   */
  explorerOut?: ((address: Hex, signal?: AbortSignal) => Promise<Hex[]>) | null;
  /**
   * Token transfers to the address, from an explorer, at any block (0.2.11). Each one older than the node's window is
   * confirmed from its receipt on the node. Left out or a throw: the node is read from the Announcer's start instead.
   */
  explorerTokens?: ((address: Hex, signal?: AbortSignal) => Promise<ExplorerToken[]>) | null;
  /** A transaction's receipt (0.2.11). null or a throw = not read. */
  receipt?: (hash: Hex) => Promise<FundingReceipt | null>;
  /** The code at an address now (0.2.19): '0x' or '' = none. Left out or a throw = not read. */
  code?: (address: Hex) => Promise<string>;
  /** The address's ETH balance at a block (0.2.18). Left out or a throw = not read. */
  balanceAt?: (address: Hex, block: bigint) => Promise<bigint>;
  /**
   * Every ETH move inside one transaction, from a call trace (0.2.18, debug_traceTransaction with callTracer). null = the
   * trace could not be read completely; left out or a throw = the node has no traces.
   */
  traceTransfers?: (hash: Hex) => Promise<{ from: string; to: string; value: bigint }[] | null>;
  /**
   * Every contract address created (CREATE/CREATE2) in a non-reverted frame of one transaction, from a call trace
   * (debug_traceTransaction with callTracer). null = unread/malformed; left out or a throw = the node has no traces.
   */
  traceCreated?: (hash: Hex) => Promise<Hex[] | null>;
};

/** Blocks before an announcement read for ETH that arrived shortly before it, without an explorer (0.2.18). */
export const ANNOUNCE_LOOKBACK = 300n;
/** Most node reads per announcement for that search (0.2.18). */
const ANNOUNCE_READS = 15;

/**
 * The ETH moves of a callTracer trace (0.2.18): every CALL, CREATE, CREATE2 or SELFDESTRUCT frame that moved value, at
 * any depth. A frame that reverted counts as nothing moved below it; a malformed frame makes the whole trace unread (null).
 */
export function traceEthMoves(trace: unknown): { from: Hex; to: Hex; value: bigint }[] | null {
  const out: { from: Hex; to: Hex; value: bigint }[] = [];
  const kinds = new Set(['CALL', 'CREATE', 'CREATE2', 'SELFDESTRUCT']);
  const walk = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== 'object' || depth > 1024) return false;
    const f = node as { type?: unknown; from?: unknown; to?: unknown; value?: unknown; error?: unknown; calls?: unknown };
    if (typeof f.error === 'string' && f.error !== '') return true; // reverted: nothing below it moved
    if (f.value !== undefined && f.value !== null && (typeof f.value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(f.value))) return false;
    const value = typeof f.value === 'string' ? BigInt(f.value) : 0n;
    if (value > 0n && typeof f.type === 'string' && kinds.has(f.type.toUpperCase())) {
      if (!isAddr(f.from) || !isAddr(f.to)) return false;
      out.push({ from: low(f.from), to: low(f.to), value });
    }
    return f.calls === undefined || f.calls === null || (Array.isArray(f.calls) && f.calls.every((c) => walk(c, depth + 1)));
  };
  return walk(trace, 0) ? out : null;
}

/**
 * Every contract address created (CREATE/CREATE2) in a non-reverted frame of a callTracer trace, at any depth.
 * A reverted frame creates nothing below it; a malformed frame makes the whole trace unread (null).
 */
export function traceCreatedAddresses(trace: unknown): Hex[] | null {
  const out: Hex[] = [];
  const walk = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== 'object' || depth > 1024) return false;
    const f = node as { type?: unknown; to?: unknown; error?: unknown; calls?: unknown };
    if (typeof f.error === 'string' && f.error !== '') return true;
    if (typeof f.type === 'string') {
      const kind = f.type.toUpperCase();
      if (kind === 'CREATE' || kind === 'CREATE2') {
        if (!isAddr(f.to)) return false;
        out.push(low(f.to));
      }
    }
    return f.calls === undefined || f.calls === null || (Array.isArray(f.calls) && f.calls.every((c) => walk(c, depth + 1)));
  };
  return walk(trace, 0) ? out : null;
}

export type FundingQuery = {
  address: Hex;
  announcements: Pick<Announcement, 'txHash' | 'caller' | 'blockNumber'>[];
  claimedTokens?: string[];
};

/** Blocks before the first announcement that are read too: a payer can fund the address first and announce later. */
export const FUNDING_WINDOW = 7_200n;
/** ERC-1155 TransferSingle(operator, from, to, id, value) and TransferBatch(operator, from, to, ids, values). */
export const TRANSFER_SINGLE_TOPIC = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62' as Hex;
export const TRANSFER_BATCH_TOPIC = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb' as Hex;
const CHUNK = 10_000n;
const MIN_CHUNK = 500n;
const PER_QUERY = 50; // addresses per eth_getLogs topic list
const CONCURRENCY = 3;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_TOPIC = /^0x0{24}[0-9a-f]{40}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const isAddr = (a: unknown): a is string => typeof a === 'string' && ADDRESS.test(a);
const isHash = (h: unknown): h is Hex => typeof h === 'string' && HASH.test(h);
const low = (a: string) => a.toLowerCase() as Hex;

/** The amount an ERC-1155 log moved: the value of TransferSingle, the sum of TransferBatch's values; null when the
 *  data cannot be read. A log of zero moves nothing (bug bounty 3 Nov). */
function erc1155Amount(topic0: string, data: unknown): bigint | null {
  if (typeof data !== 'string' || !/^0x([0-9a-fA-F]{64})*$/.test(data)) return null;
  const w = (i: number) => BigInt('0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64));
  const words = (data.length - 2) / 64;
  if (topic0 === TRANSFER_SINGLE_TOPIC) return words === 2 ? w(1) : null;
  if (words < 4) return null;
  const at = w(1) / 32n; // offset of the values array, in words
  if (at >= BigInt(words)) return null;
  const n = w(Number(at));
  if (n > BigInt(words) || Number(at) + 1 + Number(n) > words) return null;
  let sum = 0n;
  for (let i = 0; i < Number(n); i++) sum += w(Number(at) + 1 + i);
  return sum;
}
const pad = (a: string) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}` as Hex;
const topicAddr = (t: string) => `0x${t.slice(-40)}`.toLowerCase() as Hex;
const big = (v: string | number | bigint | null | undefined): bigint | null => {
  if (v === null || v === undefined || v === '') return null;
  try {
    return BigInt(v);
  } catch {
    return null;
  }
};

/** eth_getLogs over [from, to] in ranges of `chunk` blocks; a refused range is retried at half the size, down to MIN_CHUNK.
 *  `count` is called before each request (0.2.20: the older range has a budget, see logsInOldRange). */
async function logsInRange(
  r: FundingReader,
  topics: (Hex | Hex[] | null)[],
  from: bigint,
  to: bigint,
  signal?: AbortSignal,
  chunk = CHUNK,
  count?: () => void,
) {
  const logs: FundLog[] = [];
  let size = chunk > 0n ? chunk : CHUNK;
  for (let start = from; start <= to; ) {
    if (signal?.aborted) throw new Error('aborted');
    const end = start + size - 1n < to ? start + size - 1n : to;
    count?.();
    try {
      logs.push(...(await r.getLogs({ fromBlock: start, toBlock: end, topics })));
      start = end + 1n;
    } catch {
      if (size <= MIN_CHUNK) throw new Error('logs');
      size = size / 2n > MIN_CHUNK ? size / 2n : MIN_CHUNK;
    }
  }
  return logs;
}

/**
 * Most node requests one readFunding pass makes for the token history before its window, when no explorer lists it
 * (0.2.20, bug bounty 18 Nov). Arbitrum's default endpoint answers eth_getLogs for 30,000 blocks at a time, and that
 * history starts at the Announcer's deployment, about 300 million blocks back: read one range after another it took
 * some 33,000 requests (hours) before Withdraw could show who paid. Now a history that needs more requests than this is
 * not read at all (gap `range`, Withdraw stays locked with a clear reason), and one that fits is read a few ranges at a time.
 */
export const OLD_RANGE_CALLS = 4_000;
const OLD_RANGE_CONCURRENCY = 6;
/** The older range needs more requests than are left in the budget. */
class RangeCap extends Error {}
type OldRangeBudget = { left: number; size: bigint | null };

/**
 * eth_getLogs over the older range [from, to] within `budget` (0.2.20). The first request asks for the whole range (or
 * the range size this node answered before), halved while the node refuses it; the rest then goes in ranges of the size
 * that worked, up to OLD_RANGE_CONCURRENCY at a time. When the remaining ranges need more requests than are left, nothing
 * more is asked and it throws RangeCap.
 */
async function logsInOldRange(
  r: FundingReader,
  topics: (Hex | Hex[] | null)[],
  from: bigint,
  to: bigint,
  budget: OldRangeBudget,
  signal?: AbortSignal,
): Promise<FundLog[]> {
  const logs: FundLog[] = [];
  if (from > to) return logs;
  const take = () => {
    if (budget.left <= 0) throw new RangeCap('range');
    budget.left--;
  };
  const whole = to - from + 1n;
  let size = budget.size !== null && budget.size < whole ? budget.size : whole;
  let start = from;
  for (;;) {
    if (signal?.aborted) throw new Error('aborted');
    const end = start + size - 1n < to ? start + size - 1n : to;
    take();
    try {
      logs.push(...(await r.getLogs({ fromBlock: start, toBlock: end, topics })));
      start = end + 1n;
      break;
    } catch {
      if (size <= MIN_CHUNK) throw new Error('logs');
      size = size / 2n > MIN_CHUNK ? size / 2n : MIN_CHUNK;
    }
  }
  if (size < whole) budget.size = size;
  const windows: [bigint, bigint][] = [];
  for (let s = start; s <= to; s += size) windows.push([s, s + size - 1n < to ? s + size - 1n : to]);
  if (windows.length > budget.left) throw new RangeCap('range');
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (next < windows.length && failed === null) {
      const [a, b] = windows[next++];
      try {
        // a range the node refuses now is split like any other; each extra request counts against the budget
        logs.push(...(await logsInRange(r, topics, a, b, signal, size, take)));
      } catch (e) {
        failed ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(OLD_RANGE_CONCURRENCY, windows.length) }, worker));
  if (failed !== null) throw failed;
  return logs;
}

/**
 * Reads what reached each address and who sent it. ETH: the explorer's incoming transfers (when an explorer is
 * given), each confirmed on the node; EIP-7708 ETH logs where the chain has them; and, while the ETH found does not
 * account for the balance, the plain transactions to the address in the blocks around each announcement. Tokens: one
 * eth_getLogs pass for all addresses (Transfer with `to` = one of them) and one for ERC-1155 (TransferSingle and
 * TransferBatch with `to` = one of them, since 0.2.10), from FUNDING_WINDOW blocks before the first announcement to
 * the head. A node that refuses a query for a list of addresses is asked one address at a time (0.2.10); an address
 * whose logs still cannot be read gets the gap `logs`. Tokens that arrived before that window are read too (0.2.11):
 * the explorer's token transfers to the address, each confirmed from its receipt on the node, or without an explorer
 * the node itself from the Announcer's start, within OLD_RANGE_CALLS requests (0.2.20; beyond that the gap is `range`).
 * The ETH found must account for the balance exactly while the address has
 * signed nothing (nonce 0); after that only an explorer can list what reached it and what it sent, and since 0.2.11 in
 * must equal the balance plus everything sent and every fee, else the payers stay unknown (`spent`).
 */
export async function readFunding(
  reader: FundingReader,
  queries: FundingQuery[],
  opts: { startBlock: bigint; signal?: AbortSignal; lookback?: bigint },
): Promise<Record<string, Funding>> {
  const out: Record<string, Funding> = {};
  const qs = queries.filter((q) => isAddr(q?.address));
  if (!qs.length) return out;
  const head = await reader.head().catch(() => null);

  // one pass for every address: Transfer logs whose `to` (topic 2) is one of them, and ERC-1155 logs whose `to`
  // (topic 3) is one of them. A refused list is retried one address at a time; what still fails is unread for that
  // address only (`logsUnread`), never sent anywhere else.
  const logsBy = new Map<string, FundLog[]>();
  const logsUnread = new Set<string>();
  // the older token history needed more node requests than the budget allows (0.2.20): not read, for these addresses
  const rangeUnread = new Set<string>();
  const budget: OldRangeBudget = { left: OLD_RANGE_CALLS, size: null };
  const kinds: { topics: (padded: Hex | Hex[]) => (Hex | Hex[] | null)[]; toAt: number }[] = [
    { topics: (to) => [TRANSFER_TOPIC, null, to], toAt: 2 },
    { topics: (to) => [[TRANSFER_SINGLE_TOPIC, TRANSFER_BATCH_TOPIC], null, null, to], toAt: 3 },
  ];
  // the first block of the node's window: FUNDING_WINDOW blocks before the first announcement
  let from = opts.startBlock;
  if (head !== null) {
    let first = head;
    for (const q of qs) for (const a of q.announcements) if (typeof a.blockNumber === 'bigint' && a.blockNumber < first) first = a.blockNumber;
    from = first > FUNDING_WINDOW ? first - FUNDING_WINDOW : 0n;
    if (from < opts.startBlock) from = opts.startBlock;
    const keep = (l: FundLog, toAt: number) => {
      const t = l.topics?.[toAt];
      if (typeof t !== 'string') return;
      const k = topicAddr(t);
      logsBy.set(k, [...(logsBy.get(k) ?? []), l]);
    };
    // The window, and without an explorer for tokens also every block before it from the Announcer's start (0.2.11):
    // a token can reach the address any time before an announcement names it. That older range is asked in one
    // piece first and split while the node refuses it; with an explorer, each address reads it there instead.
    // The older range is read within a request budget, a few ranges at a time (0.2.20, logsInOldRange).
    const old = !reader.explorerTokens && from > opts.startBlock;
    const read = async (topics: (Hex | Hex[] | null)[], toAt: number) => {
      const logs = old ? await logsInOldRange(reader, topics, opts.startBlock, from - 1n, budget, opts.signal) : [];
      logs.push(...(await logsInRange(reader, topics, from, head, opts.signal, CHUNK)));
      for (const l of logs) keep(l, toAt);
    };
    for (const kind of kinds)
      for (let i = 0; i < qs.length; i += PER_QUERY) {
        const group = qs.slice(i, i + PER_QUERY).map((q) => pad(q.address));
        try {
          await read(kind.topics(group.length === 1 ? group[0] : group), kind.toAt);
        } catch (e) {
          // too many requests for the older range: asking one address at a time would only need more
          if (e instanceof RangeCap) {
            for (const one of group) rangeUnread.add(topicAddr(one));
            continue;
          }
          // the node refused the list (some public endpoints limit address lists): one address at a time
          for (const one of group) {
            try {
              await read(kind.topics(one), kind.toAt);
            } catch (e2) {
              (e2 instanceof RangeCap ? rangeUnread : logsUnread).add(topicAddr(one));
            }
          }
        }
      }
  }

  const txCache = new Map<string, Promise<FundingTx | null>>();
  const txOf = (h: Hex) => {
    const k = h.toLowerCase();
    if (!txCache.has(k)) txCache.set(k, reader.tx(h).catch(() => null));
    return txCache.get(k)!;
  };
  const createdCache = new Map<string, Promise<Hex[] | null>>();
  const createdOf = (h: Hex): Promise<Hex[] | null> => {
    if (!reader.traceCreated) return Promise.resolve(null);
    const k = h.toLowerCase();
    if (!createdCache.has(k)) createdCache.set(k, reader.traceCreated(h).catch(() => null));
    return createdCache.get(k)!;
  };

  const one = async (q: FundingQuery): Promise<Funding> => {
    const a = low(q.address);
    const [balance, nonce] = await Promise.all([
      reader
        .balance(q.address)
        .then((b) => (typeof b === 'bigint' && b >= 0n ? b : null))
        .catch(() => null),
      reader
        .nonce(q.address)
        .then((n) => (Number.isSafeInteger(n) && n >= 0 ? n : null))
        .catch(() => null),
    ]);
    // 0. Before the window, with an explorer (0.2.11): every token transfer to the address it lists at an older block
    //    (or at no block) is read from its receipt on the node, so only what the node confirms counts. One the node
    //    cannot confirm leaves what arrived unknown (`token`); an explorer that cannot be read is replaced by the node
    //    itself from the Announcer's start (`logs` when that fails too).
    const early: FundLog[] = [];
    let earlyToken = false;
    let earlyLogs = false;
    if (head !== null && from > opts.startBlock && reader.explorerTokens) {
      const listed = await reader.explorerTokens(q.address, opts.signal).catch(() => null);
      if (Array.isArray(listed)) {
        const have = new Set((logsBy.get(a) ?? []).map((l) => (l.transactionHash ?? '').toLowerCase()));
        for (const it of listed) {
          if (!isHash(it?.tx) || have.has(it.tx.toLowerCase())) continue;
          if (typeof it.blockNumber === 'bigint' && it.blockNumber >= from) continue; // in the window: the node pass read it
          have.add(it.tx.toLowerCase());
          const rc = reader.receipt ? await reader.receipt(it.tx).catch(() => null) : null;
          if (!rc || !Array.isArray(rc.logs)) earlyToken = true;
          else early.push(...rc.logs);
        }
      } else {
        try {
          for (const kind of kinds) early.push(...(await logsInOldRange(reader, kind.topics(pad(q.address)), opts.startBlock, from - 1n, budget, opts.signal)));
        } catch (e) {
          if (e instanceof RangeCap) rangeUnread.add(a);
          else earlyLogs = true;
        }
      }
    }

    const eth: EthIn[] = [];
    const tokens: TokenIn[] = [];
    // one ETH transfer seen twice (explorer and node, or an EIP-7708 log of a plain transaction) counts once
    const addEth = (e: EthIn) => {
      const same = eth.find((x) => x.tx.toLowerCase() === e.tx.toLowerCase() && x.from === e.from && x.value === e.value);
      if (!same) return void eth.push(e);
      if (e.direct) same.direct = true;
      same.txFrom ??= e.txFrom;
      same.blockNumber ??= e.blockNumber;
    };

    // 1. Transfer logs to the address: EIP-7708 ETH (emitted by SYSTEM_ADDRESS only), ERC-20 and ERC-721; and
    //    ERC-1155 TransferSingle and TransferBatch (operator, from, to), whose operator and sender are payers too
    const seenLog = new Set<string>();
    for (const l of [...(logsBy.get(a) ?? []), ...early]) {
      const tx = l.transactionHash;
      if (l.removed === true || !isHash(tx)) continue;
      // one log returned by two queries (a list and then a single address) counts once
      const lk = `${tx.toLowerCase()}:${String(l.logIndex ?? '')}:${(l.topics ?? []).join(',').toLowerCase()}`;
      if (seenLog.has(lk)) continue;
      seenLog.add(lk);
      const e = parseEthTransfer(l);
      if (e) {
        if (e.to === a && e.value > 0n) addEth({ tx, from: e.from, txFrom: null, value: e.value, blockNumber: e.blockNumber, direct: false });
        continue;
      }
      const t = (l.topics ?? []).map((x) => (typeof x === 'string' ? x.toLowerCase() : ''));
      if ((t[0] === TRANSFER_SINGLE_TOPIC || t[0] === TRANSFER_BATCH_TOPIC) && isAddr(l.address) && l.address.toLowerCase() !== SYSTEM_ADDRESS) {
        if (t.length !== 4 || !ADDRESS_TOPIC.test(t[1] ?? '') || !ADDRESS_TOPIC.test(t[2] ?? '') || !ADDRESS_TOPIC.test(t[3] ?? '')) continue;
        if (topicAddr(t[3] ?? '') !== a) continue;
        const amount = erc1155Amount(t[0] ?? '', l.data);
        if (amount === 0n) continue; // moved nothing: no payer, no arrival (bug bounty 3 Nov)
        const li = big(l.logIndex);
        tokens.push({
          token: low(l.address),
          from: topicAddr(t[2] ?? ''),
          operator: topicAddr(t[1] ?? ''),
          txFrom: null,
          tx,
          logIndex: li === null ? null : Number(li),
          blockNumber: big(l.blockNumber),
          value: null,
          kind: 'erc1155',
          standard: false,
        });
        continue;
      }
      if (t[0] !== TRANSFER_TOPIC || !isAddr(l.address) || l.address.toLowerCase() === SYSTEM_ADDRESS) continue;
      if (!ADDRESS_TOPIC.test(t[1] ?? '') || !ADDRESS_TOPIC.test(t[2] ?? '') || topicAddr(t[2] ?? '') !== a) continue;
      const kind = t.length === 4 ? 'erc721' : t.length === 3 ? 'erc20' : null;
      if (!kind) continue;
      const standard = kind === 'erc20' && typeof l.data === 'string' && WORD.test(l.data);
      // a Transfer of zero moved nothing: its sender is no payer and its block no arrival (bug bounty 3 Nov)
      if (standard && BigInt(l.data as string) === 0n) continue;
      const li = big(l.logIndex);
      tokens.push({
        token: low(l.address),
        from: topicAddr(t[1] ?? ''),
        txFrom: null,
        tx,
        logIndex: li === null ? null : Number(li),
        blockNumber: big(l.blockNumber),
        value: standard ? BigInt(l.data as string) : null,
        kind,
        standard,
      });
    }

    // 2. ETH the explorer lists, each one confirmed on the node (a plain payment must match the node exactly)
    let explorerOk = false;
    if (reader.explorer) {
      try {
        const items = await reader.explorer(q.address, opts.signal);
        explorerOk = true;
        for (const it of items) {
          if (!isHash(it?.tx) || typeof it.value !== 'bigint' || it.value <= 0n || !isAddr(it.from)) continue;
          const t = await txOf(it.tx);
          if (!t || t.blockNumber === null || t.blockNumber === undefined || !isAddr(t.from)) continue;
          if ((await reader.succeeded(it.tx).catch(() => null)) !== true) continue;
          if (!it.internal) {
            if (!t.to || t.to.toLowerCase() !== a || t.value !== it.value) continue;
            addEth({ tx: it.tx, from: low(t.from), txFrom: low(t.from), value: t.value, blockNumber: t.blockNumber, direct: true });
          } else addEth({ tx: it.tx, from: low(it.from), txFrom: low(t.from), value: it.value, blockNumber: t.blockNumber, direct: false });
        }
      } catch {
        explorerOk = false;
      }
    }

    // What left the address (0.2.11). Once it has signed a transaction, the ETH that reached it must equal its balance
    // plus what left: the value of every successful transaction it signed and the fee of every one, with each nonce
    // below its own found exactly once. Before, "at least the balance" was enough, so a payment that arrived after a
    // withdrawal and that a lagging explorer did not list yet left its payer out of H2.
    let left: bigint | null = null;
    if (nonce !== null && nonce > 0 && reader.explorerOut && reader.receipt) {
      try {
        const hashes = await reader.explorerOut(q.address, opts.signal);
        const nonces = new Set<number>();
        const done = new Set<string>();
        let total = 0n;
        let whole = true;
        for (const h of hashes) {
          if (!isHash(h) || done.has(h.toLowerCase())) continue;
          done.add(h.toLowerCase());
          const t = await txOf(h);
          if (!t || !isAddr(t.from) || low(t.from) !== a) continue; // not signed by this address
          const rc = await reader.receipt(h).catch(() => null);
          const n = t.nonce;
          if (!rc || typeof rc.fee !== 'bigint' || t.blockNumber === null || t.blockNumber === undefined || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n >= nonce || nonces.has(n)) {
            whole = false;
            break;
          }
          nonces.add(n);
          total += rc.fee + (rc.success ? t.value : 0n);
        }
        if (whole && nonces.size === nonce) left = total;
      } catch {
        left = null;
      }
    }

    // 3. ETH not accounted for yet: plain transactions to the address in the blocks around each announcement
    const sum = () => eth.reduce((s, e) => s + e.value, 0n);
    const accounted = () => balance !== null && nonce !== null && (nonce === 0 ? sum() === balance : left !== null && sum() - left === balance);
    const blocksRead = new Set<bigint>();
    const plainIn = async (txs: { hash: string; from: string; to?: string | null; value: bigint }[], n: bigint) => {
      blocksRead.add(n);
      for (const t of txs) {
        if (!isHash(t?.hash) || !t.to || t.to.toLowerCase() !== a || typeof t.value !== 'bigint' || t.value <= 0n || !isAddr(t.from)) continue;
        if ((await reader.succeeded(t.hash).catch(() => null)) !== true) continue;
        addEth({ tx: t.hash, from: low(t.from), txFrom: low(t.from), value: t.value, blockNumber: n, direct: true });
      }
    };
    if (head !== null && balance !== null && nonce !== null && !accounted()) {
      const blocks: bigint[] = [];
      for (const x of q.announcements) for (const n of blockOrder(x.blockNumber, head)) if (!blocks.includes(n)) blocks.push(n);
      for (const n of blocks) {
        if (accounted() || opts.signal?.aborted) break;
        const txs = await reader.blockTxs(n).catch(() => null);
        if (!txs) break; // unreadable: what is found so far stays, and the sum decides
        await plainIn(txs, n);
      }
    }

    // 3b. Without an explorer (0.2.18, bug bounty 11 Nov): ETH a contract sent inside the announcement transaction
    //     itself (read from a call trace, else from the balance change in that block), and ETH that arrived up to
    //     `lookback` blocks before the announcement (found by bisecting the balance, then read from that block).
    //     At most ANNOUNCE_READS node reads per announcement.
    let inferredByBalance = false;
    if (!reader.explorer && head !== null && balance !== null && nonce === 0 && !accounted()) {
      const balanceCache = new Map<bigint, bigint | null>();
      const inBlock = (n: bigint) => eth.filter((e) => e.blockNumber === n).reduce((s, e) => s + e.value, 0n);
      const seenTx = new Set<string>();
      const anns = q.announcements
        .filter((x) => isHash(x?.txHash) && typeof x.blockNumber === 'bigint')
        .sort((x, y) => (x.blockNumber! < y.blockNumber! ? -1 : x.blockNumber! > y.blockNumber! ? 1 : 0));
      for (const ann of anns) {
        if (accounted() || opts.signal?.aborted) break;
        if (seenTx.has(ann.txHash.toLowerCase())) continue;
        seenTx.add(ann.txHash.toLowerCase());
        let reads = 0;
        const balAt = async (n: bigint): Promise<bigint | null> => {
          if (n < 0n || !reader.balanceAt) return null;
          if (balanceCache.has(n)) return balanceCache.get(n)!;
          if (reads >= ANNOUNCE_READS) return null;
          reads++;
          const b = await reader
            .balanceAt(q.address, n)
            .then((v) => (typeof v === 'bigint' && v >= 0n ? v : null))
            .catch(() => null);
          balanceCache.set(n, b);
          return b;
        };
        const readBlock = async (n: bigint): Promise<boolean> => {
          if (blocksRead.has(n)) return true;
          if (reads >= ANNOUNCE_READS) return false;
          reads++;
          const txs = await reader.blockTxs(n).catch(() => null);
          if (!txs) return false;
          await plainIn(txs, n);
          return true;
        };
        const at = ann.blockNumber as bigint;
        const t = await txOf(ann.txHash);
        // the announcement transaction itself sent ETH to the address through a contract
        if (t && isAddr(t.from) && t.blockNumber === at && (typeof t.to !== 'string' || t.to.toLowerCase() !== a)) {
          let moves: { from: string; to: string; value: bigint }[] | null = null;
          if (reader.traceTransfers && reads < ANNOUNCE_READS) {
            reads++;
            moves = await reader.traceTransfers(ann.txHash).catch(() => null);
          }
          if (Array.isArray(moves)) {
            for (const m of moves)
              if (isAddr(m?.from) && isAddr(m.to) && low(m.to) === a && typeof m.value === 'bigint' && m.value > 0n)
                addEth({ tx: ann.txHash, from: low(m.from), txFrom: low(t.from), value: m.value, blockNumber: at, direct: false });
          } else if (
            typeof t.value === 'bigint' &&
            t.value > 0n &&
            isAddr(t.to) &&
            (await reader.succeeded(ann.txHash).catch(() => null)) === true &&
            (await readBlock(at))
          ) {
            const before = await balAt(at - 1n);
            const after = before === null ? null : await balAt(at);
            // the balance grew by exactly the transaction's value, beyond the plain payments of that block
            if (before !== null && after !== null && after - before - inBlock(at) === t.value) {
              addEth({ tx: ann.txHash, from: low(t.to), txFrom: low(t.from), value: t.value, blockNumber: at, direct: false });
              // matched by amount only, not by a trace (0.2.19, bug bounty #120): the contract may have sent its own
              // money while the transaction's value went elsewhere, so whoever funded it stays unknown
              inferredByBalance = true;
            }
          }
        }
        // each block in [first, last] where the balance rose, found by bisecting the balance, then read from that block
        const rises = async (first: bigint, last: bigint) => {
          if (accounted() || last < first) return;
          let base = await balAt(first - 1n);
          const top = base === null ? null : await balAt(last);
          let lo = first;
          while (base !== null && top !== null && top > base && lo <= last && !accounted() && !opts.signal?.aborted) {
            let l = lo;
            let h = last;
            let failed = false;
            while (l < h) {
              const mid = (l + h) / 2n;
              const b = await balAt(mid);
              if (b === null) {
                failed = true;
                break;
              }
              if (b > base) h = mid;
              else l = mid + 1n;
            }
            const b = failed ? null : await balAt(l);
            if (b === null || !(await readBlock(l)) || inBlock(l) !== b - base) break;
            base = b;
            lo = l + 1n;
          }
        };
        // ETH that arrived shortly before the announcement
        const lookback = typeof opts.lookback === 'bigint' && opts.lookback > 0n ? opts.lookback : ANNOUNCE_LOOKBACK;
        await rises(at > lookback ? at - lookback : 1n, at - 3n);
        // ETH that arrived later (0.2.19, bug bounty #41): a payment finished after the announcement, up to
        // FUNDING_WINDOW blocks later, like the scanner's late-finish rule. Its own read budget.
        reads = 0;
        await rises(at + 13n, head < at + FUNDING_WINDOW ? head : at + FUNDING_WINDOW);
      }
    }

    // 4. the sender of every transaction that paid it, and of every announcement for it
    let senderGap = false;
    for (const e of eth)
      if (!e.txFrom || !e.direct) {
        const t = await txOf(e.tx);
        if (t && isAddr(t.from)) {
          e.txFrom ??= low(t.from);
          // an EIP-7708 log of a plain transaction to the address: that transaction is the payment itself
          if (!e.direct && !!t.to && t.to.toLowerCase() === a && t.value === e.value && low(t.from) === e.from) e.direct = true;
        } else if (!e.txFrom) senderGap = true;
      }
    // ETH a contract forwarded (0.2.12): its sender is the contract and the transaction's sender may be only whoever
    // triggered it. Only when that transaction brought at least that much ETH itself is its sender the one who paid;
    // else the real funder (the contract's own money, or someone it was holding for) is not on the chain we read.
    let forwardGap = false;
    const forwarded = new Map<string, bigint>();
    for (const e of eth) if (!e.direct && e.txFrom && e.from !== e.txFrom) forwarded.set(e.tx.toLowerCase(), (forwarded.get(e.tx.toLowerCase()) ?? 0n) + e.value);
    for (const [hash, total] of forwarded) {
      const t = await txOf(hash as Hex);
      if (!t || typeof t.value !== 'bigint' || t.value < total) forwardGap = true;
    }
    for (const t of tokens) {
      const x = await txOf(t.tx);
      if (x && isAddr(x.from)) t.txFrom = low(x.from);
      else senderGap = true;
    }
    // A token a contract sent (0.2.19, bug bounty #55): when the token's sender is not the transaction's sender and has
    // code (a smart wallet, a multisig, a vault), whoever controls it cannot be read, like ETH a contract forwarded. A
    // sender whose code cannot be read counts as a contract (fail closed). A relayed transfer from a plain wallet does not.
    const codeSeen = new Map<string, boolean>();
    const hasCode = async (a: Hex): Promise<boolean> => {
      let isContract = codeSeen.get(a);
      if (isContract === undefined) {
        const c = reader.code ? await reader.code(a).catch(() => null) : null;
        isContract = c === null || (typeof c === 'string' && c !== '' && c.toLowerCase() !== '0x');
        codeSeen.set(a, isContract);
      }
      return isContract;
    };
    for (const t of tokens) {
      if (!t.txFrom || t.from === t.txFrom || !isAddr(t.from)) continue;
      if (await hasCode(t.from)) {
        forwardGap = true;
        continue;
      }
      // Empty eth_getCode at latest does not prove t.from was a plain EOA: a pre-funded CREATE/CREATE2 constructor can
      // transfer tokens and halt with RETURN(0,0) (empty runtime code) or SELFDESTRUCT in the same tx (EIP-6780).
      // Only a direct call to the token contract (e.g. relayed transferFrom / EIP-3009) or a call trace proving t.from
      // was not created in this tx clears it; otherwise fail closed.
      const x = await txOf(t.tx);
      if (!x || !isAddr(x.to)) {
        forwardGap = true;
      } else if (low(x.to) !== t.token) {
        const created = await createdOf(t.tx);
        if (created === null || created.some((addr) => isAddr(addr) && low(addr) === t.from)) forwardGap = true;
      }
    }
    // Internal ETH transfer from an address other than tx.from: in the EVM, an address !== tx.from cannot send ETH
    // without executing code in its context (deployed contract, pre-funded CREATE/CREATE2 constructor returning empty
    // code, same-tx SELFDESTRUCT under EIP-6780, or EIP-7702 delegated code). eth_getCode at latest cannot rule out a
    // pre-funded constructor, and matching tx.value does not prove who funded it (tx.value can be refunded to tx.from).
    // ETH whose sender is tx.from itself is not checked: that sender signed it (EIP-3607).
    for (const e of eth) {
      if (!e.txFrom || e.from === e.txFrom || !isAddr(e.from)) continue;
      forwardGap = true;
    }
    const announcedBy: Hex[] = [];
    for (const x of q.announcements) {
      if (isAddr(x.caller)) announcedBy.push(low(x.caller));
      const t = isHash(x.txHash) ? await txOf(x.txHash) : null;
      if (t && isAddr(t.from)) announcedBy.push(low(t.from));
      else senderGap = true;
    }

    // 5. ERC-20 candidates: every token with a Transfer log to the address, and every token an announcement claims
    const candidates: { token: Hex; fromLog: boolean }[] = [];
    for (const t of tokens) if (t.kind === 'erc20' && !candidates.some((c) => c.token === t.token)) candidates.push({ token: t.token, fromLog: true });
    for (const c of q.claimedTokens ?? [])
      if (isAddr(c) && !/^0x0{40}$/i.test(c) && !candidates.some((x) => x.token === low(c))) candidates.push({ token: low(c), fromLog: false });
    const held: HeldToken[] = await Promise.all(
      candidates.map(async (c) => ({
        ...c,
        balance: await reader
          .tokenBalance(c.token, q.address)
          .then((b) => (typeof b === 'bigint' && b >= 0n ? b : null))
          .catch(() => null),
      })),
    );

    const payers: Hex[] = [];
    const moved: Hex[] = [...eth.flatMap((e) => [e.from, e.txFrom]), ...tokens.flatMap((t) => [t.from, t.operator, t.txFrom])].filter(
      (p): p is Hex => isAddr(p),
    );
    for (const p of [...announcedBy, ...moved]) if (isAddr(p) && !payers.includes(low(p))) payers.push(low(p));
    const announcers = payers.filter((p) => !moved.some((m) => low(m) === p));

    const arrived =
      eth.length > 0 ||
      tokens.some((t) => t.kind !== 'erc20' || !t.standard || (t.value ?? 0n) > 0n) ||
      held.some((h) => (h.balance ?? 0n) > 0n);
    // a held token nobody can be seen sending: who paid it is unknown. A token found through its own log has a sender.
    const tokenGap = held.some((h) => !h.fromLog && (h.balance ?? 0n) > 0n);
    const ethOk =
      balance !== null &&
      nonce !== null &&
      (nonce === 0 ? sum() === balance : explorerOk && left !== null && sum() - left === balance);
    const logsOk = head !== null && !logsUnread.has(a) && !earlyLogs && !rangeUnread.has(a);
    let gap: FundingGap | null = null;
    if (head === null || balance === null || nonce === null) gap = 'unread';
    else if (rangeUnread.has(a)) gap = 'range';
    else if (!logsOk) gap = 'logs';
    else if (senderGap) gap = 'sender';
    else if (!ethOk) gap = nonce > 0 ? 'spent' : 'eth';
    else if (tokenGap || earlyToken) gap = 'token';
    else if (!arrived) gap = 'nothing';
    return {
      eth,
      tokens,
      held,
      balance,
      nonce,
      payers,
      announcers,
      payersKnown: gap === null,
      gap,
      viaContract: forwardGap || inferredByBalance,
      // a token balance that could not be read is not zero (0.2.11): what the address holds is then not fully known,
      // so H5 treats it as a possible token payment. It does not lock H2: a token that always reverts would.
      assetsRead: head !== null && logsOk && balance !== null && !earlyToken && held.every((h) => h.balance !== null),
    };
  };

  const queue = [...qs];
  const worker = async () => {
    while (queue.length) {
      const q = queue.shift()!;
      out[low(q.address)] = await one(q);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, qs.length) }, worker));
  return out;
}

// ------------------------------------------------------------------ announcements against the evidence

/** What an announcement's metadata claims: ETH or a token, and an amount. Short metadata claims nothing. */
export type Claim = { kind: 'eth'; amount: bigint } | { kind: 'token'; token: Hex; amount: bigint };
export function claimOf(m: ParsedMetadata | undefined): Claim | null {
  if (!m || typeof m.amount !== 'bigint' || !m.selector) return null;
  if (m.isETH) return { kind: 'eth', amount: m.amount };
  if (isAddr(m.token)) return { kind: 'token', token: low(m.token), amount: m.amount };
  return null;
}

/** True when the chain shows what the metadata claims: an ETH transfer of that amount, or that token's log with it. */
export function claimMatches(m: ParsedMetadata | undefined, f: Funding | undefined): boolean {
  const c = claimOf(m);
  if (!c || !f || c.amount <= 0n) return false;
  if (c.kind === 'eth') return f.eth.some((e) => e.value === c.amount);
  return f.tokens.some((t) => t.kind === 'erc20' && t.standard && t.token === c.token && t.value === c.amount);
}

/** Earliest first: lower block, and in the same block the one found later by the scan (scans read newest first). */
function earliestFirst(hits: Hit[]): number[] {
  return hits
    .map((h, i) => ({ i, b: typeof h?.blockNumber === 'bigint' ? h.blockNumber : 0n }))
    .sort((x, y) => (x.b === y.b ? y.i - x.i : x.b < y.b ? -1 : 1))
    .map((x) => x.i);
}

/**
 * The announcement a payment row stands on: the earliest one whose claim matches what the chain shows, else the
 * earliest one. A later announcement cannot push a matching or earlier one aside.
 */
export function pickAnnouncement(hits: Hit[], f: Funding | undefined): { index: number; matched: boolean } {
  const order = earliestFirst(hits);
  for (const i of order) if (claimMatches(hits[i]?.metaParsed, f)) return { index: i, matched: true };
  return { index: order[0] ?? 0, matched: false };
}

/** Shown on a payment when more than one announcement points to its address. */
export const MULTI_ANNOUNCEMENT = 'More than one announcement points to this address; amounts below are read from the chain.';

export type AssetUnknown = 'unread' | 'unseen' | 'nft';
export const ASSET_UNKNOWN: Record<AssetUnknown, string> = {
  unread:
    'What arrived at this address could not be read from the chain. It may hold a token: never top it up with ETH from a wallet linked to you (H5).',
  unseen:
    'Nothing this app can read has arrived at this address. It may hold a token this app does not see: never top it up with ETH from a wallet linked to you (H5).',
  nft: 'This address received a token this app cannot withdraw (ERC-721 or ERC-1155). Never top it up with ETH from a wallet linked to you (H5).',
};

export type PaymentView = {
  primary: number; // index into the hits of the announcement the row stands on
  matched: boolean; // its claim matches the chain
  multi: boolean; // more than one announcement points to this address
  sentWei: bigint; // ETH that reached the address, from the chain
  receiptTx: Hex | null; // the earliest plain ETH payment to it: what an Unlinked Receipt can be made for
  unpaid: boolean; // announced as an ETH payment, nothing has arrived and nothing ever left
  claimedWei: bigint | null; // what an announcement claims in ETH; shown only labelled as claimed
  assetUnknown: AssetUnknown | null; // why the asset is not known (H5 then treats it as a possible token)
  firstBlock: bigint; // the earliest announcement or arrival
};

/** How a payment row reads, from its announcements and the chain evidence. Nothing here trusts metadata. */
export function paymentView(hits: Hit[], f: Funding | undefined): PaymentView {
  const { index, matched } = pickAnnouncement(hits, f);
  const sentWei = (f?.eth ?? []).reduce((s, e) => s + e.value, 0n);
  const direct = (f?.eth ?? [])
    .filter((e) => e.direct)
    .sort((x, y) => ((x.blockNumber ?? 0n) < (y.blockNumber ?? 0n) ? -1 : (x.blockNumber ?? 0n) > (y.blockNumber ?? 0n) ? 1 : 0));
  const claims = hits.map((h) => claimOf(h.metaParsed));
  const ethClaim = claims.find((c): c is Extract<Claim, { kind: 'eth' }> => c?.kind === 'eth' && c.amount > 0n);
  const arrived =
    !!f &&
    (f.eth.length > 0 ||
      f.tokens.some((t) => t.kind !== 'erc20' || !t.standard || (t.value ?? 0n) > 0n) ||
      f.held.some((h) => (h.balance ?? 0n) > 0n) ||
      (f.balance ?? 0n) > 0n);
  const unpaid = !!f && f.assetsRead && !arrived && f.nonce === 0 && f.balance === 0n && !!ethClaim;
  let assetUnknown: AssetUnknown | null = null;
  if (!f || !f.assetsRead) assetUnknown = 'unread';
  else if (!arrived && !unpaid) assetUnknown = 'unseen';
  else if (f.tokens.some((t) => t.kind === 'erc721' || t.kind === 'erc1155')) assetUnknown = 'nft';
  let firstBlock: bigint | null = null;
  for (const b of [...hits.map((h) => h.blockNumber), ...(f?.eth ?? []).map((e) => e.blockNumber), ...(f?.tokens ?? []).map((t) => t.blockNumber)])
    if (typeof b === 'bigint' && (firstBlock === null || b < firstBlock)) firstBlock = b;
  return {
    primary: index,
    matched,
    multi: hits.length > 1,
    sentWei,
    receiptTx: direct[0]?.tx ?? null,
    unpaid,
    claimedWei: unpaid && ethClaim ? ethClaim.amount : null,
    assetUnknown,
    firstBlock: firstBlock ?? 0n,
  };
}

/**
 * Who sent the ETH that pays the gas of a token withdrawal (0.2.10): the sender of every ETH transfer to the address,
 * and of the transaction that carried it, except a sender that already paid a token to it in the same transaction (a
 * gas tip that came with the tokens, such as StealthBuy's, is part of that payment). Since 0.2.12 that holds per
 * sender: ETH in the same transaction from anyone who did not send the token (the key wallet, say) still counts.
 * Lowercase, unique. null = not known: the funding was not read, or not every source and sender of it was (payersKnown
 * false). H5 compares these against every wallet linked to you.
 */
export function gasSenders(f: Funding | undefined): Hex[] | null {
  if (!f || f.payersKnown !== true) return null;
  // who already paid the token(s) that came in each transaction: only those senders are covered by the payment itself
  const tokenPayers = new Map<string, Set<string>>();
  for (const t of f.tokens) {
    const k = t.tx.toLowerCase();
    const set = tokenPayers.get(k) ?? new Set<string>();
    for (const p of [t.from, t.operator, t.txFrom]) if (isAddr(p)) set.add(low(p));
    tokenPayers.set(k, set);
  }
  const out: Hex[] = [];
  for (const e of f.eth) {
    const covered = tokenPayers.get(e.tx.toLowerCase());
    for (const p of [e.from, e.txFrom]) if (isAddr(p) && !covered?.has(low(p)) && !out.includes(low(p))) out.push(low(p));
  }
  return out;
}

/**
 * The ETH senders gasSenders leaves out (0.2.20, bug bounty 25 Nov): the ones that sent a token to the address in the
 * same transaction. That ETH is part of the token payment, so it is not held against its payer, but H5 still compares
 * these senders with every wallet linked to you (guards.ts gasBundled): before, a key wallet or registrant that sent the
 * token and its gas in one transaction left the gas list empty, and H5 passed. Lowercase, unique; null like gasSenders.
 */
export function bundledGasSenders(f: Funding | undefined): Hex[] | null {
  if (!f || f.payersKnown !== true) return null;
  const all = new Set<string>();
  for (const e of f.eth) for (const p of [e.from, e.txFrom]) if (isAddr(p)) all.add(low(p));
  const kept = new Set(gasSenders(f) ?? []);
  return [...all].filter((p) => !kept.has(p as Hex)) as Hex[];
}

/**
 * The block the funds arrived in (0.2.10): the latest block of an ETH transfer or a token log to the address, read
 * from the chain. The timing check takes the time of this block, not of the announcement: a payer can announce long
 * before or after paying. null = no arrival with a known block.
 */
export function arrivalBlock(f: Funding | undefined): bigint | null {
  let b: bigint | null = null;
  for (const x of [...(f?.eth ?? []).filter((e) => e.value > 0n).map((e) => e.blockNumber), ...(f?.tokens ?? []).map((t) => t.blockNumber)])
    if (typeof x === 'bigint' && (b === null || x > b)) b = x;
  return b;
}

/**
 * The order tokens are offered for Withdraw: the token the row's announcement claims when the chain matches it, then
 * a confirmed standard token, then the one that arrived first. Only tokens with a balance are kept.
 */
export function orderTokens<T extends { address: Hex; balance: bigint; check?: { hasCode: boolean | null; standardTransfer: boolean | null } }>(
  tokens: T[],
  f: Funding | undefined,
  claimed: Hex | null,
): T[] {
  const firstSeen = (a: Hex) => {
    let b: bigint | null = null;
    for (const t of f?.tokens ?? []) if (t.token === a.toLowerCase() && t.blockNumber !== null && (b === null || t.blockNumber < b)) b = t.blockNumber;
    return b;
  };
  const rank = (t: T) => (claimed && t.address.toLowerCase() === claimed.toLowerCase() ? 0 : t.check?.hasCode === true && t.check.standardTransfer === true ? 1 : 2);
  return tokens
    .filter((t) => t.balance > 0n)
    .sort((x, y) => {
      const r = rank(x) - rank(y);
      if (r) return r;
      const bx = firstSeen(x.address);
      const by = firstSeen(y.address);
      if (bx === by) return 0;
      if (bx === null) return 1;
      if (by === null) return -1;
      return bx < by ? -1 : 1;
    });
}

// ------------------------------------------------------------------ explorer: incoming ETH from Blockscout

type BsRef = { hash?: string | null } | null | undefined;
type BsIn = {
  hash?: string | null;
  transaction_hash?: string | null;
  tx_hash?: string | null;
  from?: BsRef;
  to?: BsRef;
  value?: string | null;
  status?: string | null;
  success?: boolean | null;
  block_number?: number | string | null;
  block?: number | string | null;
};
type BsPage = { items?: BsIn[]; next_page_params?: Record<string, string | number | null> | null };
const PAGES = 4;
const TIMEOUT_MS = 15_000;

async function getPage(url: URL, signal?: AbortSignal): Promise<BsPage | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(url.toString(), { headers: { accept: 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctrl.signal });
      if (res.status === 404) return null; // the explorer has never seen the address
      if (res.ok) return (await res.json()) as BsPage;
      if (res.status !== 429 && res.status < 500) throw new Error(`http-${res.status}`);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('http-')) throw e;
      if (signal?.aborted) throw new Error('aborted');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
  throw new Error('unreachable');
}

/** All items of a Blockscout list with filter=to (or from). A cut list, or more than PAGES pages, counts as unreadable (fail safe). */
async function listTo(base: string, path: string, signal?: AbortSignal, filter: 'to' | 'from' = 'to'): Promise<BsIn[]> {
  const out: BsIn[] = [];
  let next: BsPage['next_page_params'] = undefined;
  for (let p = 0; p < PAGES; p++) {
    const url = new URL(base + path);
    url.searchParams.set('filter', filter);
    for (const [k, v] of Object.entries(next ?? {})) if (v !== null && v !== undefined) url.searchParams.set(k, String(v));
    const page = await getPage(url, signal);
    if (!page) {
      if (p === 0) return out; // the explorer has never seen the address
      throw new CutList(); // a 404 in the middle of the list is not its end
    }
    out.push(...pageItems(page));
    next = page.next_page_params;
    if (!next) return out;
  }
  throw new Error('too many');
}

const wei = (v: unknown): bigint | null => {
  if (typeof v !== 'string' || !/^\d{1,78}$/.test(v)) return null;
  return BigInt(v);
};

/** Incoming ETH from Blockscout's public API: plain transactions to the address, and internal transfers to it. */
export function blockscoutIncoming(base: string) {
  return async (address: Hex, signal?: AbortSignal): Promise<ExplorerIn[]> => {
    const a = address.toLowerCase();
    const out: ExplorerIn[] = [];
    for (const t of await listTo(base, `/addresses/${address}/transactions`, signal)) {
      const v = wei(t.value);
      if (!v || !isHash(t.hash) || (t.to?.hash ?? '').toLowerCase() !== a || !isAddr(t.from?.hash) || (t.status && t.status !== 'ok')) continue;
      out.push({ tx: t.hash, from: t.from!.hash!, value: v, internal: false });
    }
    for (const t of await listTo(base, `/addresses/${address}/internal-transactions`, signal)) {
      const v = wei(t.value);
      const h = t.transaction_hash ?? t.tx_hash;
      if (!v || !isHash(h) || (t.to?.hash ?? '').toLowerCase() !== a || !isAddr(t.from?.hash) || t.success === false) continue;
      out.push({ tx: h, from: t.from!.hash!, value: v, internal: true });
    }
    return out;
  };
}

/** The transactions an address signed, from Blockscout's public API (0.2.11): their hashes, each checked on the node. */
export function blockscoutOutgoing(base: string) {
  return async (address: Hex, signal?: AbortSignal): Promise<Hex[]> => {
    const a = address.toLowerCase();
    const out: Hex[] = [];
    for (const t of await listTo(base, `/addresses/${address}/transactions`, signal, 'from'))
      if (isHash(t.hash) && (t.from?.hash ?? '').toLowerCase() === a && !out.includes(t.hash)) out.push(t.hash);
    return out;
  };
}

/** Token transfers to an address, from Blockscout's public API (0.2.11): transaction and block, each read again on the node. */
export function blockscoutTokensIn(base: string) {
  return async (address: Hex, signal?: AbortSignal): Promise<ExplorerToken[]> => {
    const a = address.toLowerCase();
    const out: ExplorerToken[] = [];
    for (const t of await listTo(base, `/addresses/${address}/token-transfers`, signal)) {
      const h = t.transaction_hash ?? t.tx_hash;
      if (!isHash(h) || (t.to?.hash ?? '').toLowerCase() !== a) continue;
      out.push({ tx: h, blockNumber: big(t.block_number ?? t.block ?? null) });
    }
    return out;
  };
}
