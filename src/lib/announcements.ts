// Reads ERC-5564 announcements, newest first. Source: Blockscout's public API, or plain eth_getLogs over RPC.
import { decodeEventLog, type Hex, type PublicClient } from 'viem';
import { ANNOUNCER, REGISTRY, announcerAbi, registryAbi } from './abi';
import type { Net } from './chains';

export type Announcement = {
  schemeId: bigint;
  stealthAddress: Hex;
  caller: Hex;
  ephemeralPubKey: Hex;
  metadata: Hex;
  txHash: Hex;
  blockNumber: bigint;
  timestamp?: number; // ms
};

type BsLog = { topics: (Hex | null)[]; data: Hex; transaction_hash: Hex; block_number: number; block_timestamp?: string };
type BsPage = { items?: BsLog[]; next_page_params?: Record<string, string | number> | null };

/** A Blockscout list that stopped before its end. What was read of it is not the whole list. */
export class CutList extends Error {
  constructor() {
    super('Blockscout returned an incomplete list');
  }
}

/**
 * The items of one Blockscout list page. Only a page that names no next one ends a list: a body without a list, or an
 * empty page that still names a next one, is a cut list and throws CutList, so it is never read as a complete one.
 */
export function pageItems<T>(body: { items?: T[]; next_page_params?: unknown } | null | undefined): T[] {
  const items = body?.items;
  if (!Array.isArray(items) || (!items.length && body?.next_page_params)) throw new CutList();
  return items;
}

function decode(topics: (Hex | null)[], data: Hex) {
  const t = topics.filter((x): x is Hex => !!x);
  if (t.length < 4) return null;
  try {
    const d = decodeEventLog({ abi: announcerAbi, eventName: 'Announcement', topics: t as [Hex, ...Hex[]], data });
    return d.args;
  } catch {
    return null;
  }
}

export type ReadProgress = { read: number; oldest?: number };

/** Blockscout: pages of logs, newest first, until `since` (ms) or the end. A list cut before that throws CutList. */
export async function* fromBlockscout(net: Net, since: number, signal?: AbortSignal): AsyncGenerator<Announcement[]> {
  let next: BsPage['next_page_params'] = undefined;
  for (let page = 0; page < 2000; page++) {
    const url = new URL(`${net.blockscout}/addresses/${ANNOUNCER}/logs`);
    for (const [k, v] of Object.entries(next ?? {})) url.searchParams.set(k, String(v));
    let res: Response | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      res = await fetch(url.toString(), { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
      if (res.ok) break;
      if (res.status === 429 || res.status >= 500) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      else break;
    }
    if (!res || !res.ok) throw new Error(`Blockscout returned ${res?.status ?? 'nothing'}`);
    const body = (await res.json()) as BsPage;
    const out: Announcement[] = [];
    let stop = false;
    for (const l of pageItems(body)) {
      const ts = l.block_timestamp ? Date.parse(l.block_timestamp) : undefined;
      if (ts !== undefined && ts < since) {
        stop = true;
        break;
      }
      const a = decode(l.topics, l.data);
      if (!a) continue;
      out.push({
        schemeId: a.schemeId,
        stealthAddress: a.stealthAddress,
        caller: a.caller,
        ephemeralPubKey: a.ephemeralPubKey,
        metadata: a.metadata,
        txHash: l.transaction_hash,
        blockNumber: BigInt(l.block_number),
        timestamp: ts,
      });
    }
    yield out;
    next = body.next_page_params;
    if (stop || !next) return;
  }
  throw new CutList(); // more pages than the cap: older announcements were not read
}

/**
 * Every wallet that published this meta-address in the ERC-6538 Registry (0.2.15, bug bounty 8 Nov), for H1: a wallet
 * that registered it once is tied to it in public, even after it registered another one. Read from Blockscout as the
 * Registry's whole log list, filtered here, so the request names nobody. null = could not be read (or no explorer).
 */
export async function registrantsOf(net: Net, meta: Hex, schemeId: bigint, signal?: AbortSignal, maxPages = 400): Promise<Hex[] | null> {
  if (!net.blockscout) return null;
  const want = meta.toLowerCase();
  const out: Hex[] = [];
  let next: BsPage['next_page_params'] = undefined;
  try {
    for (let page = 0; page < maxPages; page++) {
      const url = new URL(`${net.blockscout}/addresses/${REGISTRY}/logs`);
      for (const [k, v] of Object.entries(next ?? {})) url.searchParams.set(k, String(v));
      const res = await fetch(url.toString(), { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
      if (!res.ok) return null;
      const body = (await res.json()) as BsPage;
      for (const l of pageItems(body)) {
        const t = (l.topics ?? []).filter((x): x is Hex => !!x);
        if (t.length < 3) continue;
        try {
          const d = decodeEventLog({ abi: registryAbi, eventName: 'StealthMetaAddressSet', topics: t as [Hex, ...Hex[]], data: l.data });
          if (d.args.schemeId === schemeId && d.args.stealthMetaAddress.toLowerCase() === want && !out.some((x) => x.toLowerCase() === d.args.registrant.toLowerCase()))
            out.push(d.args.registrant);
        } catch {
          /* another event of the Registry */
        }
      }
      next = body.next_page_params;
      if (!next) return out;
    }
    return null; // more pages than the cap: not fully read
  } catch {
    return null;
  }
}

/**
 * registrantsOf read from the node instead of Blockscout (0.2.17, D13): with "Read from: RPC" the page must not ask the
 * explorer anything. The Registry's StealthMetaAddressSet logs for this scheme, newest first, from the Announcer's start
 * block (the Registry was deployed after it on every network we list) to the head, in ranges that shrink when the node
 * limits them. null = could not be read, or more than maxCalls requests would be needed (H1 then counts the key wallet
 * and the connected one only, as when Blockscout is down).
 */
export async function registrantsOfRpc(
  net: Net,
  client: Pick<PublicClient, 'getBlockNumber' | 'getLogs'>,
  meta: Hex,
  schemeId: bigint,
  signal?: AbortSignal,
  maxCalls = 2000,
): Promise<Hex[] | null> {
  const want = meta.toLowerCase();
  const out: Hex[] = [];
  try {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const from0 = net.announcerStartBlock;
    let step = 50_000n;
    // a range that needs more calls than allowed even at full width is not read at all (0.2.18): null, not a partial list
    if (head >= from0 && (head - from0) / step + 1n > BigInt(maxCalls)) return null;
    let to = head;
    let calls = 0;
    while (to >= from0) {
      if (signal?.aborted || ++calls > maxCalls) return null;
      const from = to - step + 1n > from0 ? to - step + 1n : from0;
      let logs;
      try {
        logs = await client.getLogs({
          address: REGISTRY,
          event: registryAbi[0],
          args: { schemeId },
          fromBlock: from,
          toBlock: to,
        });
      } catch (e) {
        if (step > 1_000n) {
          step /= 5n; // provider range limit: shrink and retry
          continue;
        }
        throw e;
      }
      for (const l of logs) {
        const r = l.args.registrant;
        if (l.args.schemeId === schemeId && typeof r === 'string' && l.args.stealthMetaAddress?.toLowerCase() === want && !out.some((x) => x.toLowerCase() === r.toLowerCase()))
          out.push(r);
      }
      to = from - 1n;
    }
    return out;
  } catch {
    return null;
  }
}

/** The newest block Blockscout has indexed, or null if it can't be read. Blockscout can fall hours behind the chain. */
export async function blockscoutHead(net: Net, signal?: AbortSignal): Promise<bigint | null> {
  if (!net.blockscout) return null;
  try {
    const res = await fetch(`${net.blockscout}/blocks?type=block`, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { items?: { height?: number }[] };
    const h = body.items?.[0]?.height;
    return typeof h === 'number' ? BigInt(h) : null;
  } catch {
    return null;
  }
}

/**
 * The block of the newest Announcer log Blockscout lists (0.2.20, bug bounty 16 Nov), 'none' when it lists none, null
 * when it cannot be read. Blockscout's block list can be current while its log index is hours behind, so the block head
 * alone does not say which announcements it can return: everything above this block is read from the node instead.
 */
export async function blockscoutNewestAnnouncement(net: Net, signal?: AbortSignal): Promise<bigint | 'none' | null> {
  if (!net.blockscout) return null;
  try {
    const res = await fetch(`${net.blockscout}/addresses/${ANNOUNCER}/logs`, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    if (!res.ok) return null;
    const body = (await res.json()) as BsPage;
    const items = body.items ?? [];
    if (!items.length) return 'none';
    let newest: bigint | null = null;
    for (const l of items) {
      const b = typeof l.block_number === 'number' || (typeof l.block_number === 'string' && /^\d+$/.test(l.block_number)) ? BigInt(l.block_number) : null;
      if (b === null) return null;
      if (newest === null || b > newest) newest = b;
    }
    return newest;
  } catch {
    return null;
  }
}

/** RPC: eth_getLogs in block ranges, newest range first. */
export async function* fromRpc(
  net: Net,
  client: PublicClient,
  sinceBlock: bigint,
  signal?: AbortSignal,
): AsyncGenerator<Announcement[]> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const from0 = sinceBlock > net.announcerStartBlock ? sinceBlock : net.announcerStartBlock;
  let step = 50_000n;
  let to = head;
  while (to >= from0) {
    if (signal?.aborted) return;
    const from = to - step + 1n > from0 ? to - step + 1n : from0;
    try {
      const logs = await client.getLogs({
        address: ANNOUNCER,
        event: announcerAbi[0],
        fromBlock: from,
        toBlock: to,
      });
      const out: Announcement[] = logs
        .map((l) => ({
          schemeId: l.args.schemeId!,
          stealthAddress: l.args.stealthAddress!,
          caller: l.args.caller!,
          ephemeralPubKey: l.args.ephemeralPubKey!,
          metadata: l.args.metadata!,
          txHash: l.transactionHash!,
          blockNumber: l.blockNumber!,
        }))
        .reverse();
      yield out;
      to = from - 1n;
    } catch (e) {
      if (step > 1_000n) step /= 5n; // provider range limit: shrink and retry
      else throw e;
    }
  }
}
