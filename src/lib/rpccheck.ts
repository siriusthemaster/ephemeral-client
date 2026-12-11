// Settings: a custom RPC endpoint is checked before it is saved (Discord bug report, 10 Dec 2026). An invalid or
// wrong-network endpoint used to be saved silently, and "Find my payments" then failed with a generic HTTP error.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Why a typed endpoint cannot be used, or null when the URL itself looks fine. Empty means "use the default". */
export function rpcUrlProblem(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/\s/u.test(s)) return 'The RPC endpoint must not contain spaces.';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return 'That is not a valid URL. An RPC endpoint looks like https://your-node.example/rpc';
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return null;
  if (u.protocol === 'http:') return 'Use an https:// endpoint. Plain http:// is only allowed for a node on this computer (localhost).';
  return 'The RPC endpoint must start with https://';
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/** Ask the endpoint for eth_chainId. Null when it answers for `chainId`, otherwise a sentence to show in Settings. */
export async function probeRpc(url: string, chainId: number, label: string, fetchImpl: FetchLike = (u, i) => fetch(u, i), timeoutMs = 8000): Promise<string | null> {
  const bad = rpcUrlProblem(url);
  if (bad) return bad;
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const r = await fetchImpl(url.trim(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: ctl?.signal });
    if (!r.ok) return `The endpoint answered with HTTP ${r.status}. Check the URL or your API key. Nothing was saved.`;
    let j: any;
    try {
      j = await r.json();
    } catch {
      return 'The endpoint did not answer with JSON-RPC. Check that the URL points to an Ethereum RPC. Nothing was saved.';
    }
    if (j?.error) return `The endpoint returned an error (${String(j.error.message ?? 'unknown').slice(0, 80)}). Nothing was saved.`;
    const got = typeof j?.result === 'string' ? Number.parseInt(j.result, 16) : NaN;
    if (!Number.isFinite(got)) return 'The endpoint did not return a chain id. Nothing was saved.';
    if (got !== chainId) return `This endpoint is for chain ${got}, not ${label} (chain ${chainId}). Nothing was saved.`;
    return null;
  } catch (e: any) {
    if (e?.name === 'AbortError') return `The endpoint did not answer within ${Math.round(timeoutMs / 1000)} seconds. Nothing was saved.`;
    return 'Could not reach the endpoint (network error, or it does not allow requests from this page). Nothing was saved.';
  } finally {
    if (t) clearTimeout(t);
  }
}

/** A stored endpoint that is not even a valid URL (saved by an older version) is ignored, so the default is used. */
export const usableStoredRpc = (v: string): string => (rpcUrlProblem(v) ? '' : v.trim());
