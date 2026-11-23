// EIP-7708 (Glamsterdam): every ETH transfer with a value emits a log, so ETH that reaches or leaves a stealth address
// can be read with plain eth_getLogs, from any node, without an explorer or traces. The log is an ERC-20 style
// Transfer(from, to, value) with exactly three topics, emitted from SYSTEM_ADDRESS. A contract cannot emit a log from
// that address, so only the emitter tells an ETH transfer apart from a token Transfer: never trust the topics alone.
// Not logged by the EIP: zero value and self transfers, gas (base fee burn and priority fee) and validator withdrawals,
// so logs give where ETH went, not the balance; read the balance itself when it matters.
import type { Hex } from 'viem';

export const SYSTEM_ADDRESS = '0xfffffffffffffffffffffffffffffffffffffffe' as Hex;
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex; // Transfer(address,address,uint256)

/** Glamsterdam activation time (unix seconds) per network, from EIP-7773; null = not scheduled yet. */
export const GLAMSTERDAM: Record<'mainnet' | 'sepolia' | 'hoodi', number | null> = {
  mainnet: null,
  sepolia: 1791294816, // 2026-10-06 13:53:36 UTC, epoch 353024
  hoodi: 1793036568, // 2026-10-26 17:42:48 UTC, epoch 132352
};
/** First Sepolia block at or after the activation time. */
export const SEPOLIA_GLAMSTERDAM_BLOCK = 11856337n;

/** True when the network has Glamsterdam (and so EIP-7708 logs) at `timestampSec`. Unknown networks: false. */
export function glamsterdamActive(net: string, timestampSec: number): boolean {
  const at = (GLAMSTERDAM as Record<string, number | null | undefined>)[net];
  return typeof at === 'number' && Number.isFinite(timestampSec) && timestampSec >= at;
}

/** A log as eth_getLogs returns it (hex strings), or a viem formatted log (bigint and number fields). */
export type RawLog = {
  address?: string | null;
  topics?: readonly (string | null)[];
  data?: string | null;
  blockNumber?: string | number | bigint | null;
  transactionHash?: string | null;
  logIndex?: string | number | null;
  removed?: boolean;
};

export type EthTransfer = { from: Hex; to: Hex; value: bigint; blockNumber: bigint | null; tx: string | null; logIndex: number | null };

const ADDR_TOPIC = /^0x0{24}[0-9a-f]{40}$/;
const WORD = /^0x[0-9a-f]{64}$/;

/** True only for an EIP-7708 ETH transfer log: emitted by SYSTEM_ADDRESS, Transfer topic, three topics, one word of data. */
export function isEthTransferLog(l: RawLog | null | undefined): boolean {
  if (!l || l.removed === true) return false;
  if (typeof l.address !== 'string' || l.address.toLowerCase() !== SYSTEM_ADDRESS) return false;
  const t = l.topics ?? [];
  if (t.length !== 3 || (t[0] ?? '').toLowerCase() !== TRANSFER_TOPIC) return false;
  if (!ADDR_TOPIC.test((t[1] ?? '').toLowerCase()) || !ADDR_TOPIC.test((t[2] ?? '').toLowerCase())) return false;
  return typeof l.data === 'string' && WORD.test(l.data.toLowerCase());
}

const num = (v: string | number | bigint | null | undefined): bigint | null => {
  if (v === null || v === undefined || v === '') return null;
  try {
    return BigInt(v);
  } catch {
    return null;
  }
};

/** The ETH transfer an EIP-7708 log records, or null for any other log. Addresses come back lowercase. */
export function parseEthTransfer(l: RawLog | null | undefined): EthTransfer | null {
  if (!isEthTransferLog(l)) return null;
  const t = l!.topics!;
  const li = num(l!.logIndex);
  return {
    from: `0x${t[1]!.slice(-40).toLowerCase()}` as Hex,
    to: `0x${t[2]!.slice(-40).toLowerCase()}` as Hex,
    value: BigInt(l!.data!),
    blockNumber: num(l!.blockNumber),
    tx: typeof l!.transactionHash === 'string' ? l!.transactionHash.toLowerCase() : null,
    logIndex: li === null ? null : Number(li),
  };
}

/** Every ETH transfer in `logs`, other logs skipped, duplicates (same transaction and log index) dropped. */
export function ethTransfers(logs: readonly RawLog[]): EthTransfer[] {
  const seen = new Set<string>();
  const out: EthTransfer[] = [];
  for (const l of logs) {
    const e = parseEthTransfer(l);
    if (!e) continue;
    const k = e.tx !== null && e.logIndex !== null ? `${e.tx}:${e.logIndex}` : null;
    if (k !== null) {
      if (seen.has(k)) continue;
      seen.add(k);
    }
    out.push(e);
  }
  return out;
}

export type EthLogQuery = { direction: 'in' | 'out'; address: Hex; topics: (Hex | Hex[] | null)[] };

/**
 * The eth_getLogs filters that read every ETH transfer into ('in') and out of ('out') the given addresses: one filter
 * per direction per batch of `batch` addresses (topic positions take a list, matched as OR). So the request count
 * depends on the number of block ranges, not on the number of addresses. Invalid and repeated addresses are skipped.
 */
export function ethTransferQueries(addresses: readonly string[], batch = 100): EthLogQuery[] {
  const size = Number.isInteger(batch) && batch > 0 ? batch : 100;
  const seen = new Set<string>();
  const padded: Hex[] = [];
  for (const a of addresses) {
    const k = typeof a === 'string' ? a.toLowerCase() : '';
    if (!/^0x[0-9a-f]{40}$/.test(k) || seen.has(k)) continue;
    seen.add(k);
    padded.push(`0x${'0'.repeat(24)}${k.slice(2)}` as Hex);
  }
  const out: EthLogQuery[] = [];
  for (let i = 0; i < padded.length; i += size) {
    const part = padded.slice(i, i + size);
    out.push({ direction: 'in', address: SYSTEM_ADDRESS, topics: [TRANSFER_TOPIC, null, part] });
    out.push({ direction: 'out', address: SYSTEM_ADDRESS, topics: [TRANSFER_TOPIC, part] });
  }
  return out;
}

export type EthFlow = {
  address: Hex;
  received: bigint;
  sent: bigint;
  ins: number;
  outs: number;
  payers: Hex[]; // who sent ETH in, first seen order
  destinations: Hex[]; // where ETH went out, first seen order
  backToPayer: boolean; // some ETH went out to an address that had paid this one
};

/** Per address of `addresses`: ETH in and out, payers, destinations, and whether ETH went back to a payer. */
export function ethFlows(transfers: readonly EthTransfer[], addresses: readonly string[]): EthFlow[] {
  const flows = new Map<string, EthFlow>();
  for (const a of addresses) {
    const k = typeof a === 'string' ? a.toLowerCase() : '';
    if (!/^0x[0-9a-f]{40}$/.test(k) || flows.has(k)) continue;
    flows.set(k, { address: k as Hex, received: 0n, sent: 0n, ins: 0, outs: 0, payers: [], destinations: [], backToPayer: false });
  }
  const add = (list: Hex[], a: Hex) => {
    if (!list.includes(a)) list.push(a);
  };
  for (const t of transfers) {
    const to = flows.get(t.to);
    if (to) {
      to.received += t.value;
      to.ins++;
      add(to.payers, t.from);
    }
    const from = flows.get(t.from);
    if (from) {
      from.sent += t.value;
      from.outs++;
      add(from.destinations, t.to);
    }
  }
  for (const f of flows.values()) f.backToPayer = f.destinations.some((d) => f.payers.includes(d));
  return [...flows.values()];
}
