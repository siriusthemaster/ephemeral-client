// What the collector check (H3) compares a destination with (0.2.20, bug bounty 16 and 17 Nov). In memory only.
import type { Hex } from 'viem';
import { destinationsFromHistory } from './guards';
import type { Transfer } from './history';

type Scanned = { own: Hex[]; history: Transfer[]; session: Transfer[] };

/** `list` without repeats of the same `key`, first seen order. */
function unique<T>(list: T[], key: (x: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const x of list) if (!seen.has(key(x))) seen.set(key(x), x);
  return [...seen.values()];
}

/**
 * What the scans in this tab found on each network: your payment addresses, where they sent funds (from chain history)
 * and the withdrawals made in this tab, per meta-address and network. Never stored; cleared when the keys are
 * forgotten. H3 checks a destination against every network scanned here: before, your own payment address on another
 * network read as "a destination no other payment of yours went to" (bug bounty 16 Nov).
 */
export class ScanMemory {
  private nets = new Map<string, Map<string, Scanned>>();

  private of(meta: string, net: string): Scanned {
    const k = meta.toLowerCase();
    const nets = this.nets.get(k) ?? new Map<string, Scanned>();
    this.nets.set(k, nets);
    const s = nets.get(net) ?? { own: [], history: [], session: [] };
    nets.set(net, s);
    return s;
  }

  /**
   * A scan of `net` found these payment addresses, and (once loaded) this history of what they sent. Added to what
   * earlier scans of `net` in this tab found, never in place of it: a later scan can look back fewer days, be stopped,
   * or not load its history, and the addresses and destinations it misses are still yours.
   */
  remember(meta: string, net: string, own: Hex[], history: Transfer[]): void {
    const s = this.of(meta, net);
    s.own = unique([...s.own, ...own], (a) => a.toLowerCase());
    s.history = unique([...s.history, ...history], (t) => `${t.from}>${t.to}`.toLowerCase());
  }

  /** A withdrawal made in this tab: kept for the other networks, whose own list of it is gone once the network changes. */
  withdrawal(meta: string, net: string, t: Transfer): void {
    this.of(meta, net).session.push(t);
  }

  /** Your payment addresses and what they sent, on every network scanned in this tab except `net`. */
  others(meta: string, net: string): { own: Hex[]; history: Transfer[] } {
    const out = { own: [] as Hex[], history: [] as Transfer[] };
    for (const [k, v] of this.nets.get(meta.toLowerCase()) ?? []) {
      if (k === net) continue;
      out.own.push(...v.own);
      out.history.push(...v.history, ...v.session);
    }
    return out;
  }

  clear(): void {
    this.nets.clear();
  }
}

/**
 * The H3 inputs for withdrawing `payment` on `net`: every payment address of yours (this network's scan and every other
 * network scanned in this tab) and every destination another payment of yours sent to. What `payment` sent itself is
 * left out (bug bounty 17 Nov): a retry after a failed transaction, or the next token to the same place, adds no link.
 */
export function collectorInput(
  memory: ScanMemory,
  meta: string,
  net: string,
  payment: Hex,
  ownHere: Hex[],
  transfersHere: Transfer[],
): { own: Hex[]; used: Hex[] } {
  const o = memory.others(meta, net);
  const own = [...ownHere, ...o.own];
  return { own, used: destinationsFromHistory(own, [...transfersHere, ...o.history], payment) };
}
