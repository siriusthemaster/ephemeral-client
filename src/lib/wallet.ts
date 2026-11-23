// Finds browser wallets (EIP-6963, with window.ethereum as fallback) and talks to the chosen one.
import type { EIP1193Provider } from 'viem';

export type WalletInfo = { uuid: string; name: string; icon: string; rdns: string; provider: EIP1193Provider };

type AnnounceEvent = CustomEvent<{ info: { uuid: string; name: string; icon: string; rdns: string }; provider: EIP1193Provider }>;

export function discoverWallets(onChange: (w: WalletInfo[]) => void): () => void {
  const found = new Map<string, WalletInfo>();
  const handler = (e: Event) => {
    const d = (e as AnnounceEvent).detail;
    if (!d?.info?.uuid) return;
    found.set(d.info.uuid, { ...d.info, provider: d.provider });
    onChange([...found.values()]);
  };
  window.addEventListener('eip6963:announceProvider', handler);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  const t = setTimeout(() => {
    const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (!found.size && eth) {
      found.set('injected', { uuid: 'injected', name: 'Browser wallet', icon: '', rdns: 'injected', provider: eth });
      onChange([...found.values()]);
    }
  }, 400);
  return () => {
    clearTimeout(t);
    window.removeEventListener('eip6963:announceProvider', handler);
  };
}
