// A compact strip in the app header with live pool
// numbers from the same /stats.json as ephemeral.money/stats. Shown only after launch (live: true) and only with valid
// numbers; before launch, on an error or with the numbers off, the strip is not shown at all.
// Read only: no wallet data, no address and no key ever goes into this request (plain GET, no credentials, no referrer).

export const STATS_PAGE = 'https://ephemeral.money/stats/?ref=app';
export const STATS_REFRESH_MS = 60_000;

/** Where to read the numbers. On ephemeral.money the stats proxy is same origin; anywhere else the main site's. */
export function statsSources(host: string): string[] {
  const h = host.toLowerCase();
  if (h === 'ephemeral.money' || h === 'www.ephemeral.money') return ['/api/stats.json'];
  return ['https://ephemeral.money/api/stats.json'];
}

const n = (x: unknown): number | null => {
  if (x === null || x === undefined || x === '') return null;
  const v = Number(x);
  return Number.isFinite(v) ? v : null;
};
const fmt = (v: number, dp: number) => v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

/** ETH with the same rounding as the stats page: 418.6, 21.48, 0.035. */
export function fmtEth(x: unknown): string | null {
  const v = n(x);
  if (v === null || v < 0) return null;
  const dp = v >= 10000 ? 0 : v >= 100 ? 1 : v >= 1 ? 2 : v >= 0.01 ? 3 : v > 0 ? 4 : 0;
  return fmt(v, dp);
}
export function fmtInt(x: unknown): string | null {
  const v = n(x);
  return v === null || v < 0 ? null : fmt(Math.round(v), 0);
}

export type StripItem = { key: 'vol24' | 'fees' | 'holders'; label: string; value: string; unit: string };

/** The 3 numbers of the strip, or null when the strip must stay hidden (before launch, bad shape, missing numbers). */
export function stripItems(j: unknown): StripItem[] | null {
  if (!j || typeof j !== 'object') return null;
  const d = j as { live?: unknown; off?: unknown; volume?: { h24Eth?: unknown }; fees?: { totalEth?: unknown }; holders?: unknown };
  if (d.live !== true || d.off === true) return null;
  const vol = fmtEth(d.volume && d.volume.h24Eth);
  const fees = fmtEth(d.fees && d.fees.totalEth);
  const holders = fmtInt(d.holders);
  if (vol === null || fees === null || holders === null) return null;
  return [
    { key: 'vol24', label: '24h volume', value: vol, unit: 'ETH' },
    { key: 'fees', label: 'Hook fees', value: fees, unit: 'ETH' },
    { key: 'holders', label: 'Holders', value: holders, unit: '' },
  ];
}
