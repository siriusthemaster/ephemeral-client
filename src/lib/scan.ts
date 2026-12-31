// Finds our payments among all announcements. The view-tag test discards 255 of 256 strangers cheaply.
import type { PublicClient } from 'viem';
import { CutList, blockscoutHead, blockscoutNewestAnnouncement, fromBlockscout, fromRpc, type Announcement } from './announcements';
import type { Net } from './chains';
import { SCHEME_ID, checkAnnouncement, parseMetadata, type StealthKeys } from './stealth';

/** One announcement that is ours, with its parsed metadata. */
export type Hit = Announcement & { metaParsed: ReturnType<typeof parseMetadata> };
/**
 * One payment address. The fields on top are its earliest announcement; `announcements` holds every announcement that
 * points to the address (0.2.9), earliest first. Before, a second announcement for the same address replaced the row,
 * so a later one, forged or not, decided the amount, the asset and the payer shown. Which one a row stands on is now
 * decided against the chain (funding.ts, pickAnnouncement).
 */
export type Found = Hit & { announcements: Hit[] };
export type ScanProgress = {
  checked: number;
  found: number;
  oldest?: number;
  /** Blocks Blockscout is behind the chain head; those blocks were read over RPC instead. */
  indexLag?: number;
};

const BLOCKS_PER_DAY = 7200n; // Ethereum; a network with other block times sets its own (chains.ts blocksPerDay)
const OVERLAP = 64n; // re-read a few indexed blocks over RPC, in case of reorgs at Blockscout's edge
const MAX_GAP_DAYS = 30n; // Blockscout this many days behind is effectively down: use RPC for the whole scan

/**
 * Blocks per day measured from two block timestamps about a day's worth of configured blocks apart (0.2.19). Never
 * below the configured value: a range read too wide only costs time, one read too narrow misses payments. A read that
 * fails keeps the configured value.
 */
export async function measuredBlocksPerDay(
  client: Pick<PublicClient, 'getBlock'>,
  head: bigint,
  configured: bigint,
): Promise<bigint> {
  try {
    const span = configured < head ? configured : head;
    if (span < 100n) return configured;
    const [a, b] = await Promise.all([client.getBlock({ blockNumber: head - span }), client.getBlock({ blockNumber: head })]);
    const secs = Number(b.timestamp - a.timestamp);
    if (!Number.isFinite(secs) || secs <= 0) return configured;
    const measured = (span * 86_400n) / BigInt(secs);
    return measured > configured ? measured : configured;
  } catch {
    return configured;
  }
}

export async function scan(
  net: Net,
  client: PublicClient,
  // `legacy`: the keys an older high-S signature of the same wallet gave (stealth.ts legacyKeysFromSignature, 0.2.11).
  // Announcements are tested with them too, so payments made to that older meta-address are still found.
  keys: StealthKeys & { legacy?: StealthKeys | null },
  days: number | null, // null = everything since the Announcer was deployed
  source: 'blockscout' | 'rpc',
  onProgress: (p: ScanProgress) => void,
  signal?: AbortSignal,
): Promise<Found[]> {
  const groups = new Map<string, { hit: Hit; at: number }[]>(); // lowercase payment address -> its announcements
  const seen = new Set<string>();
  let order = 0;
  let checked = 0;
  let oldest: number | undefined;
  let indexLag: number | undefined;

  const head = await client.getBlockNumber({ cacheTime: 0 }); // uncached: a payment from the last seconds must be in range
  // blocks per day from the chain's own recent block times (0.2.19, bug bounty #18, #14): a constant goes stale when a
  // network shortens its block time (Base did), and a 7 day range then covered hours. The constant stays the floor.
  const configured = typeof net.blocksPerDay === 'bigint' && net.blocksPerDay > 0n ? net.blocksPerDay : BLOCKS_PER_DAY;
  const perDay = days === null ? configured : await measuredBlocksPerDay(client, head, configured);
  const MAX_GAP = MAX_GAP_DAYS * perDay;
  const sinceBlock = days === null ? 0n : head > BigInt(days) * perDay ? head - BigInt(days) * perDay : 0n;
  const sinceMs = days === null ? 0 : Date.now() - days * 86400e3;

  const sources: AsyncGenerator<Announcement[]>[] = [];
  if (source === 'rpc' || !net.blockscout) {
    sources.push(fromRpc(net, client, sinceBlock, signal));
  } else {
    const bsHead = await blockscoutHead(net, signal);
    // the newest announcement Blockscout lists (0.2.20, bug bounty 16 Nov): its log index can stall hours behind its
    // block list, and an announcement in between came from neither source. Unreadable = the whole range over RPC.
    const bsNewest = bsHead === null ? null : await blockscoutNewestAnnouncement(net, signal);
    if (bsHead === null || bsNewest === null || head - bsHead > MAX_GAP) {
      sources.push(fromRpc(net, client, sinceBlock, signal));
      if (bsHead !== null) indexLag = Number(head - bsHead);
    } else {
      // Blocks above what Blockscout can return come straight from the node, then Blockscout covers the rest: above its
      // block head, and above its newest announcement (none listed: everything in range comes from the node).
      const covered = bsNewest === 'none' ? 0n : bsNewest < bsHead ? bsNewest : bsHead;
      const gapFrom = covered > OVERLAP ? covered - OVERLAP : 0n;
      if (head > bsHead) indexLag = Number(head - bsHead);
      sources.push(fromRpc(net, client, gapFrom > sinceBlock ? gapFrom : sinceBlock, signal));
      sources.push(blockscoutOrRpc(net, client, sinceMs, sinceBlock, signal));
    }
  }

  const report = () => onProgress({ checked, found: groups.size, oldest, indexLag });
  report();
  for (const gen of sources) {
    for await (const batch of gen) {
      for (let i = 0; i < batch.length; i++) {
        if (signal?.aborted) return collect(groups);
        const a = batch[i];
        // the same log from both sources counts once; two different announcements in one transaction count twice
        const key = `${a.txHash}:${a.stealthAddress}:${a.ephemeralPubKey}:${a.metadata}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        checked++;
        if (a.timestamp !== undefined) oldest = a.timestamp;
        if (a.schemeId !== SCHEME_ID) continue;
        let meta;
        try {
          meta = parseMetadata(a.metadata);
        } catch {
          continue;
        }
        const ann = { ephemeralPublicKey: a.ephemeralPubKey, viewTag: meta.viewTag, stealthAddress: a.stealthAddress };
        const hit = checkAnnouncement(keys, ann) ?? (keys.legacy ? checkAnnouncement(keys.legacy, ann) : null);
        if (hit) {
          const k = hit.toLowerCase();
          const list = groups.get(k) ?? [];
          list.push({ hit: { ...a, metaParsed: meta }, at: order++ });
          groups.set(k, list);
        }
        if (checked % 40 === 0) {
          report();
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      report();
    }
  }
  return collect(groups);
}

/**
 * Blockscout's announcements, and when its list is cut before the end, the whole range from the node instead: what was
 * cut off would be missing without a word. The scan skips the announcements it already has.
 */
async function* blockscoutOrRpc(net: Net, client: PublicClient, sinceMs: number, sinceBlock: bigint, signal?: AbortSignal) {
  try {
    yield* fromBlockscout(net, sinceMs, signal);
  } catch (e) {
    if (!(e instanceof CutList)) throw e;
    yield* fromRpc(net, client, sinceBlock, signal);
  }
}

/**
 * One row per payment address, in the order the scan first met them (newest first). Every announcement is kept,
 * earliest first: lower block, and in one block the one read later (both sources read newest first).
 */
function collect(groups: Map<string, { hit: Hit; at: number }[]>): Found[] {
  const out: Found[] = [];
  for (const list of groups.values()) {
    const hits = [...list]
      .sort((x, y) => (x.hit.blockNumber === y.hit.blockNumber ? y.at - x.at : x.hit.blockNumber < y.hit.blockNumber ? -1 : 1))
      .map((x) => x.hit);
    out.push({ ...hits[0], announcements: hits });
  }
  return out;
}
