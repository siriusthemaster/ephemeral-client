// What the collector check (H3) compares a destination with (0.2.20, bug bounty 16 and 17 Nov). In memory only.
import type { Hex } from 'viem';
import { destinationsFromHistory } from './guards';
import type { Transfer } from './history';

/** complete: the last finished history load of this network covered every payment (full range, scan not stopped). */
type Scanned = { own: Hex[]; history: Transfer[]; session: Transfer[]; complete: boolean };

const tkey = (t: Transfer) => `${String(t.from).toLowerCase()}>${String(t.to).toLowerCase()}`;

function mergeOwn(a: readonly Hex[], b: readonly Hex[]): Hex[] {
  const seen = new Set<string>();
  const out: Hex[] = [];
  for (const x of [...a, ...b]) {
    const k = String(x).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

function mergeTransfers(a: readonly Transfer[], b: readonly Transfer[]): Transfer[] {
  const seen = new Set<string>();
  const out: Transfer[] = [];
  for (const t of [...a, ...b]) {
    const k = tkey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/**
 * What the scans in this tab found on each network: your payment addresses, where they sent funds (from chain history)
 * and the withdrawals made in this tab, per meta-address and network. Never stored; cleared when the keys are
 * forgotten. H3 checks a destination against every network scanned here: before, your own payment address on another
 * network read as "a destination no other payment of yours went to" (bug bounty 16 Nov).
 *
 * H3 bug bounty (11 Dec): a rescan, a shorter range or a network change used to overwrite what an earlier scan had
 * found, and a stale or aborted scan could land after a newer one. Now every write merges, each network keeps its own
 * completeness flag, and each scan carries a generation token: a write from an older generation is dropped.
 */
export class ScanMemory {
  private nets = new Map<string, Map<string, Scanned>>();
  private gens = new Map<string, number>();

  private of(meta: string, net: string): Scanned {
    const k = meta.toLowerCase();
    const nets = this.nets.get(k) ?? new Map<string, Scanned>();
    this.nets.set(k, nets);
    const s = nets.get(net) ?? { own: [], history: [], session: [], complete: false };
    nets.set(net, s);
    return s;
  }

  private gkey(meta: string, net: string): string {
    return `${meta.toLowerCase()}|${net}`;
  }

  /** A new scan of `net` starts. Returns its generation token; writes with an older token are ignored. */
  begin(meta: string, net: string): number {
    const k = this.gkey(meta, net);
    const g = (this.gens.get(k) ?? 0) + 1;
    this.gens.set(k, g);
    return g;
  }

  /** True when `gen` is still the latest scan of `net` (or no token was given). */
  current(meta: string, net: string, gen?: number): boolean {
    return gen === undefined || this.gens.get(this.gkey(meta, net)) === gen;
  }

  /**
   * A scan of `net` found these payment addresses, and (once loaded) this history of what they sent. Merged with what
   * earlier scans of `net` found, never replacing it. `complete` (when given) records whether this load covered
   * everything. Returns false, and changes nothing, when `gen` is not the latest scan of `net`.
   */
  remember(meta: string, net: string, own: Hex[], history: Transfer[], opts: { gen?: number; complete?: boolean } = {}): boolean {
    if (!this.current(meta, net, opts.gen)) return false;
    const s = this.of(meta, net);
    s.own = mergeOwn(s.own, own);
    s.history = mergeTransfers(s.history, history);
    if (opts.complete !== undefined) s.complete = opts.complete;
    return true;
  }

  /** A withdrawal made in this tab: kept for the other networks, whose own list of it is gone once the network changes. */
  withdrawal(meta: string, net: string, t: Transfer): void {
    const s = this.of(meta, net);
    s.session = mergeTransfers(s.session, [t]);
  }

  /** What every earlier scan of `net` itself found (merged), so a shorter rescan of the same network forgets nothing. */
  here(meta: string, net: string): { own: Hex[]; history: Transfer[] } {
    const s = this.nets.get(meta.toLowerCase())?.get(net);
    return s ? { own: [...s.own], history: [...s.history, ...s.session] } : { own: [], history: [] };
  }

  /** Your payment addresses and what they sent, on every network scanned in this tab except `net`. */
  others(meta: string, net: string): { own: Hex[]; history: Transfer[]; incomplete: string[] } {
    const out = { own: [] as Hex[], history: [] as Transfer[], incomplete: [] as string[] };
    for (const [k, v] of this.nets.get(meta.toLowerCase()) ?? []) {
      if (k === net) continue;
      out.own.push(...v.own);
      out.history.push(...v.history, ...v.session);
      if (!v.complete) out.incomplete.push(k);
    }
    return out;
  }

  clear(): void {
    this.nets.clear();
    this.gens.clear();
  }
}

/**
 * The H3 inputs for withdrawing `payment` on `net`: every payment address of yours (this network's scans and every other
 * network scanned in this tab) and every destination another payment of yours sent to. What `payment` sent itself is
 * left out (bug bounty 17 Nov): a retry after a failed transaction, or the next token to the same place, adds no link.
 * `othersIncomplete` lists networks scanned in this tab whose history is not complete: H3 then reads as incomplete.
 */
export function collectorInput(
  memory: ScanMemory,
  meta: string,
  net: string,
  payment: Hex,
  ownHere: Hex[],
  transfersHere: Transfer[],
): { own: Hex[]; used: Hex[]; othersIncomplete: string[] } {
  const h = memory.here(meta, net);
  const o = memory.others(meta, net);
  const own = mergeOwn(mergeOwn(ownHere, h.own), o.own);
  const transfers = mergeTransfers(mergeTransfers(transfersHere, h.history), o.history);
  return { own, used: destinationsFromHistory(own, transfers, payment), othersIncomplete: o.incomplete };
}
