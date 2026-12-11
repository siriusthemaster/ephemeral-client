import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import QRCode from 'qrcode';
import { erc20Abi, formatEther, formatUnits, isAddress, parseEther, type Address, type Hex, type PublicClient } from 'viem';
import { NETS, netByChainId, netByKey, netVisible, type Net } from './lib/chains';
import { probeRpc, rpcUrlProblem, usableStoredRpc } from './lib/rpccheck';
import { discoverWallets, type WalletInfo } from './lib/wallet';
import {
  balancesOf,
  noncesOf,
  checkFinish,
  connect,
  deriveKeys,
  finishPayment,
  PAY_STEP,
  fundingReaderFor,
  historyNodeFor,
  privateClientFor,
  publicClientFor,
  SET_RPC,
  tokenReaderFor,
  quoteWithdrawETH,
  quoteWithdrawToken,
  registerKeys,
  registeredMeta,
  registeredMap,
  registryNow,
  ETH_WITHDRAW_PROBLEM,
  isUserRejection,
  PAY_PROBLEM,
  waitRegistration,
  resolveRecipient,
  sendETH,
  switchChain,
  tokenInfo,
  walletClientFor,
  withdrawETH,
  withdrawToken,
  withdrawTokenThenRest,
  TokenWithdrawStop,
  otherTokensLeft,
  type FinishCheck,
  type PendingPayment,
  type SendResult,
  type WalletKeys,
  type WithdrawQuote,
} from './lib/io';
import { KEY_MESSAGE_V1, SCHEME_ID, metaAddressOf, metaAddressURI, paymentKeyFor, type MetaAddress } from './lib/stealth';
import { registrantsOf, registrantsOfRpc } from './lib/announcements';
import { scan, type Found, type ScanProgress } from './lib/scan';
import {
  DEFAULT_SCAN_RANGE,
  NON_STANDARD_TOKEN,
  POLICY,
  SCAN_RANGES,
  blocking,
  recheck,
  scanCoverage,
  scanDays,
  warnings,
  withdrawChecks,
  H1_REGISTRY_UNREAD,
  l1Of,
  H5_REGISTRY_UNREAD,
  type Check,
  type ScanRange,
} from './lib/guards';
import { checkToken, historyAddresses, loadWithdrawalHistory, type TokenCheck, type Transfer } from './lib/history';
import { ScanMemory, collectorInput } from './lib/collector';
import {
  ASSET_UNKNOWN,
  FUNDING_GAP,
  MULTI_ANNOUNCEMENT,
  arrivalBlock,
  blockscoutIncoming,
  bundledGasSenders,
  blockscoutOutgoing,
  blockscoutTokensIn,
  claimOf,
  gasSenders,
  orderTokens,
  paymentView,
  readFunding,
  type Funding,
  type PaymentView,
} from './lib/funding';
import { formatEthExact, normalizeHandle, prettyDate, receiptUrl, type Receipt } from './lib/receipt-core';
import { confirmPayment, fieldsFor, findPayment, signReceipt, type Payment } from './lib/receipt';
import { downloadCanvas, drawPayCard, drawReceiptCard, shareCanvas } from './lib/cards';
import { STATS_PAGE, STATS_REFRESH_MS, statsSources, stripItems, type StripItem } from './lib/livestats';

declare const __BUILD__: string;
const VERSION = `0.2.21-beta · build ${typeof __BUILD__ === 'string' ? __BUILD__ : 'dev'}`;
/** Where this client is served from, e.g. /app/beta/. Pay links point here, not at the site root. */
const BASE = import.meta.env.BASE_URL || '/';
const BETA_CAP = parseEther('0.25');

const load = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
const save = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage blocked: settings stay for this tab only */
  }
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const eth = (wei: bigint, d = 5) => {
  const s = formatEther(wei);
  const [i, f = ''] = s.split('.');
  return f ? `${i}.${f.slice(0, d)}`.replace(/\.?0+$/, '') : i;
};
const errText = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  if (/user (rejected|denied)|rejected the request/i.test(m)) return 'You rejected the request in your wallet.';
  return m.split('\n')[0].slice(0, 240);
};

type Tab = 'receive' | 'send' | 'settings';

/** 17.10: live pool numbers in the header, from the public /stats.json; nothing shows before launch or on an error. */
function LiveStrip() {
  const [items, setItems] = useState<StripItem[] | null>(null);
  useEffect(() => {
    let stop = false;
    const srcs = statsSources(location.hostname);
    const read = async () => {
      if (document.hidden) return;
      for (const u of srcs) {
        try {
          const r = await fetch(u, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
          const j: unknown = await r.json();
          if (!stop) setItems(stripItems(j));
          return;
        } catch {
          /* next source */
        }
      }
    };
    void read();
    const t = setInterval(() => void read(), STATS_REFRESH_MS);
    const vis = () => void read();
    document.addEventListener('visibilitychange', vis);
    return () => {
      stop = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', vis);
    };
  }, []);
  if (!items) return null;
  return (
    <a className="live-strip mono" href={STATS_PAGE} target="_blank" rel="noopener noreferrer" aria-label="Live pool numbers, open ephemeral.money/stats">
      <i className="ls-dot" aria-hidden="true" />
      {items.map((it) => (
        <span key={it.key} className={`ls-item ls-${it.key}`}>
          <span className="ls-k">{it.label}</span> <b>{it.value}</b>
          {it.unit ? <span className="ls-k"> {it.unit}</span> : null}
        </span>
      ))}
      <span className="ls-more">Live numbers ↗</span>
    </a>
  );
}

export function App() {
  const params = useMemo(() => new URLSearchParams(location.search), []);
  const dev = params.has('dev');
  const l2 = params.has('l2');
  const netFlags = { dev, l2 };
  // Pay links: ?to=<ENS name, address or st:eth: meta-address>&amount=<ETH> open Send, prefilled.
  const payTo = (params.get('to') ?? '').slice(0, 300);
  const payAmount = /^\d{1,6}(\.\d{1,18})?$/.test(params.get('amount') ?? '') ? (params.get('amount') as string) : '';
  const [netKey, setNetKey] = useState(load('eph.net', 'mainnet'));
  const netPicked = netByKey(netKey);
  const net = netVisible(netPicked, netFlags) ? netPicked : NETS[0];
  // the RPC endpoint of the network actually shown, not of the stored one: a stored beta network opened without ?l2
  // falls back to Ethereum, and its endpoint must not answer for Ethereum (0.2.15, bug bounty 8 Nov)
  const [rpc, setRpc] = useState(usableStoredRpc(load(`eph.rpc.${net.key}`, '')));
  const [source, setSource] = useState<'blockscout' | 'rpc'>(load('eph.source', 'blockscout') as 'blockscout' | 'rpc');
  const [tab, setTab] = useState<Tab>(payTo ? 'send' : 'receive');

  const [wallets, setWallets] = useState<WalletInfo[]>([]);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [connectErr, setConnectErr] = useState('');
  const [keys, setKeys] = useState<WalletKeys | null>(null);
  // The account the wallet reports right now, set as soon as the wallet says so (0.2.11): key creation checks it after
  // signing, so a switch while the wallet was open never binds one account's keys to another.
  const accountNow = useRef<Address | null>(null);

  useEffect(() => discoverWallets(setWallets), []);
  // forgotten keys take what their scans found in this tab with them (0.2.20)
  useEffect(() => {
    if (!keys) scannedNets.clear();
  }, [keys]);
  useEffect(() => setRpc(usableStoredRpc(load(`eph.rpc.${net.key}`, ''))), [net.key]);

  const client = useMemo(() => publicClientFor(net, rpc, wallet?.provider), [net, rpc, wallet]);
  // Every read that carries the payment addresses (Receive: scan, funding, history, token checks, withdraw) goes to the
  // RPC endpoint of Settings only, never on to the wallet's provider (0.2.10).
  const reads = useMemo(() => privateClientFor(net, rpc), [net, rpc]);
  const walletClient = useMemo(
    () => (wallet && account ? walletClientFor(net, wallet.provider, account) : null),
    [net, wallet, account],
  );
  const wrongChain = !!account && chainId !== null && chainId !== net.chain.id;

  // Keys belong to one wallet account: forget them when the account changes.
  useEffect(() => {
    const p = wallet?.provider;
    if (!p?.on) return;
    const onAccounts = (a: unknown) => {
      const list = a as Address[];
      accountNow.current = list?.[0] ?? null;
      setAccount(list?.[0] ?? null);
      setKeys(null);
    };
    const onChain = (c: unknown) => {
      const id = Number(c);
      setChainId(id);
      const n = netByChainId(id);
      if (n && netVisible(n, netFlags)) {
        setNetKey(n.key);
        save('eph.net', n.key);
      }
    };
    p.on('accountsChanged', onAccounts);
    p.on('chainChanged', onChain);
    return () => {
      p.removeListener?.('accountsChanged', onAccounts);
      p.removeListener?.('chainChanged', onChain);
    };
  }, [wallet, dev]);

  const doConnect = async (w: WalletInfo) => {
    setConnectErr('');
    try {
      const r = await connect(w.provider);
      accountNow.current = r.account;
      setWallet(w);
      setAccount(r.account);
      setChainId(r.chainId);
      const n = netByChainId(r.chainId);
      if (n && netVisible(n, netFlags)) {
        setNetKey(n.key);
        save('eph.net', n.key);
      }
    } catch (e) {
      setConnectErr(errText(e));
    }
  };

  const doSwitch = async () => {
    if (!wallet) return;
    try {
      await switchChain(wallet.provider, net.chain.id);
      setChainId(net.chain.id);
    } catch (e) {
      setConnectErr(errText(e));
    }
  };

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <img src={`${BASE}mark.png`} alt="" width={26} height={26} />
          <span>ephemeral</span>
          <span className="pill">beta</span>
        </div>
        <div className="top-right">
          <span className="chip mono">{net.label}</span>
          {account ? (
            <span className="chip mono" title={account}>
              {short(account)}
            </span>
          ) : null}
        </div>
        <LiveStrip />
      </header>

      <main className="wrap">
        <section className="intro">
          <h1>Every payment lands on a new address.</h1>
          <p className="muted">
            Receive on one-time addresses only you can find. Keys come from one signature and never leave this tab.
          </p>
        </section>

        {!account ? (
          <section className="card">
            <div className="k">CONNECT</div>
            <p>Connect the wallet you will receive with. It signs one message, twice, to create your keys. Signing never moves funds.</p>
            <div className="wallets">
              {wallets.length ? (
                wallets.map((w) => (
                  <button key={w.uuid} className="btn" onClick={() => doConnect(w)}>
                    {w.icon ? <img src={w.icon} alt="" width={18} height={18} /> : null}
                    {w.name}
                  </button>
                ))
              ) : (
                <p className="muted">No browser wallet found. Open this page in a wallet's browser, or install one.</p>
              )}
            </div>
            {connectErr ? <p className="err">{connectErr}</p> : null}
          </section>
        ) : wrongChain ? (
          <section className="card warn">
            <p>
              Your wallet is on another network. This page is set to <b>{net.label}</b>.
            </p>
            <button className="btn primary" onClick={doSwitch}>
              Switch wallet to {net.label}
            </button>
            {connectErr ? <p className="err">{connectErr}</p> : null}
          </section>
        ) : null}

        <nav className="tabs" role="tablist">
          {(['receive', 'send', 'settings'] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'tab on' : 'tab'} onClick={() => setTab(t)}>
              {t === 'receive' ? 'Receive' : t === 'send' ? 'Send' : 'Settings'}
            </button>
          ))}
        </nav>

        {tab === 'receive' ? (
          // keyed by network (0.2.19, bug bounty #20, #35): a network change starts the card fresh, so no row, history
          // status, used destination or pending payment of another network is checked against this one
          <Receive
            key={`receive:${net.key}`}
            net={net}
            rpc={rpc}
            source={source}
            client={reads}
            wallet={wallet}
            walletClient={walletClient}
            account={account}
            disabled={!account || wrongChain}
            keys={keys}
            setKeys={setKeys}
            currentAccount={() => accountNow.current}
          />
        ) : null}
        {tab === 'send' ? (
          <>
            <Send
              key={`send:${net.key}`}
              net={net}
              rpc={rpc}
              client={client}
              walletClient={walletClient}
              account={account}
              disabled={!account || wrongChain}
              initialTo={payTo}
              initialAmount={payAmount}
            />
          </>
        ) : null}
        {tab === 'settings' ? (
          <Settings
            dev={dev}
            l2={l2}
            net={net}
            setNetKey={(k) => {
              setNetKey(k);
              save('eph.net', k);
              setKeys((x) => x); // keys are chain independent
            }}
            rpc={rpc}
            setRpc={(v) => {
              setRpc(v);
              save(`eph.rpc.${net.key}`, v);
            }}
            source={source}
            setSource={(s) => {
              setSource(s);
              save('eph.source', s);
            }}
            forget={() => setKeys(null)}
            hasKeys={!!keys}
          />
        ) : null}
      </main>

      <footer className="foot">
        <span>
          {VERSION} · non-custodial · keys live in this tab only ·{' '}
          <a href="https://ephemeral.money/docs/" target="_blank" rel="noreferrer">
            docs
          </a>{' '}
          ·{' '}
          <a href="mailto:security@ephemeral.money">security@ephemeral.money</a>
        </span>
      </footer>
    </div>
  );
}

// ------------------------------------------------------------------ Receive

function Receive(props: {
  net: Net;
  rpc: string;
  source: 'blockscout' | 'rpc';
  client: ReturnType<typeof publicClientFor>;
  wallet: WalletInfo | null;
  walletClient: ReturnType<typeof walletClientFor> | null;
  account: Address | null;
  disabled: boolean;
  keys: WalletKeys | null;
  setKeys: (k: WalletKeys | null) => void;
  currentAccount: () => Address | null;
}) {
  const { net, client, walletClient, account, keys, setKeys, disabled } = props;
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  const [registered, setRegistered] = useState<'unknown' | 'yes' | 'no' | 'other' | 'legacy'>('unknown');
  // The handle shown on share cards and signed into receipts. Kept in this tab only.
  const [handle, setHandle] = useState('');
  const meta = keys ? metaAddressOf(keys) : null;
  const legacyMeta = keys?.legacy ? metaAddressOf(keys.legacy) : null;
  const uri = meta ? metaAddressURI(meta) : '';

  useEffect(() => {
    setQr('');
    if (uri) QRCode.toDataURL(uri, { margin: 1, width: 360, color: { dark: '#0B0B0B', light: '#F4F4F0' } }).then(setQr).catch(() => setQr(''));
  }, [uri]);

  useEffect(() => {
    setRegistered('unknown');
    if (!meta || !account) return;
    registeredMeta(client, account)
      .then((m) =>
        setRegistered(
          !m ? 'no' : m.toLowerCase() === meta.toLowerCase() ? 'yes' : legacyMeta && m.toLowerCase() === legacyMeta.toLowerCase() ? 'legacy' : 'other',
        ),
      )
      .catch(() => setRegistered('unknown'));
  }, [meta, legacyMeta, account, client]);

  const create = async () => {
    if (!walletClient || !account) return;
    setErr('');
    setBusy('Sign twice in your wallet. The second signature checks that your wallet can recreate the keys.');
    try {
      // the signer must be this account, and it must still be the connected one when signing is done (0.2.11)
      setKeys(await deriveKeys(walletClient, account, props.currentAccount));
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy('');
    }
  };

  const register = async () => {
    if (!walletClient || !account || !meta) return;
    setErr('');
    setBusy('Confirm the registration in your wallet');
    try {
      const h = await registerKeys(walletClient, account, meta);
      setBusy('Waiting for confirmation');
      await waitRegistration(client, h, { registrant: account, meta }); // reverted, cancelled or not matching what was sent is an error (0.2.15, CLIENT-03)
      setRegistered('yes');
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <section className="card">
        <div className="k">1 · YOUR KEYS</div>
        {!keys ? (
          <>
            <p>
              Your spending and viewing keys come from one signature of this wallet, so the same wallet recreates them on any
              device. Nothing is stored. Signing does not move funds.
            </p>
            <details className="details">
              <summary>Exact message you will sign</summary>
              <pre className="mono pre">{KEY_MESSAGE_V1}</pre>
            </details>
            <button className="btn primary" disabled={disabled || !!busy} onClick={create}>
              Create my keys
            </button>
          </>
        ) : (
          <>
            <p className="muted">Share this. Every payer who uses it pays a brand-new address that only you can find.</p>
            {keys.legacy && (keys.signedHigh === true || registered === 'legacy') ? (
              <p className="muted small" data-testid="legacy-keys">
                Your wallet signed in a form that older versions of this app turned into a different meta-address. Share the
                one below from now on. Payments to the older one are still found while this wallet signs the same way.
              </p>
            ) : null}
            <div className="meta">
              <code className="mono break">{uri}</code>
              <div className="row">
                <button
                  className="btn"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(uri);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    } catch {
                      /* clipboard blocked */
                    }
                  }}
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              {qr ? <img className="qr" src={qr} alt="QR code of your stealth meta-address" width={180} height={180} /> : null}
            </div>
            <PayCard uri={uri} handle={handle} setHandle={setHandle} />
            <div className="sub">
              <div className="k">REGISTRY (OPTIONAL)</div>
              {registered === 'yes' ? (
                <>
                  <p className="ok">Registered for {short(account ?? '')} on {net.label}. People can pay you by your address or ENS name.</p>
                  <PayLink account={account} />
                </>
              ) : (
                <>
                  <p className="muted">
                    Registering lets people pay you by your normal address or ENS name. It publicly ties this wallet to your
                    meta-address, so never withdraw a payment back to this wallet (H1).
                    {registered === 'legacy'
                      ? ' This wallet has your older meta-address registered. Payments to it are still found; registering replaces it with the one above.'
                      : ''}
                  </p>
                  {registered === 'other' ? (
                    // 0.2.15 (bug bounty 8 Nov): keys come from this wallet's signature, and a signer that signs the
                    // message differently gives other keys. Payments to the registered meta-address would not show here.
                    <p className="err small">
                      This wallet has a different meta-address registered. If you made that one with this wallet, your keys
                      came out different this time (a wallet that signs the key message differently gives other keys), so
                      payments sent to it do not show here. Recreate the keys with the wallet you used then before you
                      register again: registering replaces it.
                    </p>
                  ) : null}
                  <button className="btn" disabled={disabled || !!busy} onClick={register}>
                    Register on {net.label}
                  </button>
                </>
              )}
            </div>
          </>
        )}
        {busy ? <p className="busy">{busy}</p> : null}
        {err ? <p className="err">{err}</p> : null}
      </section>

      {keys ? <Payments {...props} keys={keys} handle={handle} setHandle={setHandle} /> : null}
      <PolicyCard />
    </>
  );
}

/** A token a payment address holds, read from the chain: its address, balance and the checks behind Withdraw. */
type TokenRow = { address: Address; symbol: string; formatted: string; balance: bigint; check?: TokenCheck };
type Row = Found & {
  balance?: bigint;
  unpaid?: boolean;
  /** What reached the address and who sent it, from the chain (0.2.9). Missing = not read. */
  funding?: Funding;
  /** How the row reads from its announcements and that evidence: amount sent, receipt, warnings. */
  view?: PaymentView;
  /** Every token it holds, in the order Withdraw offers them. The asset never comes from announcement metadata. */
  tokens?: TokenRow[];
  /** The token Withdraw offers: the first of `tokens`. */
  token?: TokenRow;
  /** When the funds arrived: the time of the latest block an ETH transfer or a token log reached the address (0.2.10). */
  receivedAt?: number;
  /** The arrival block is known but its time could not be read (0.2.15): the timing check warns. */
  receivedAtUnknown?: boolean;
};

/** A token offered for Withdraw needs confirmed contract code; one without a standard Transfer log is flagged (0.2.8). */
const tokenOffered = (t: Row['token']) => !!t && t.balance > 0n && t.check?.hasCode === true;
const tokenFlagged = (t: Row['token']) => !!t && t.balance > 0n && t.check?.standardTransfer !== true;
/**
 * The addresses known only from this payment's announcements (callers and announcement transaction senders) that moved
 * nothing to it, read from the chain (0.2.20, bug bounty 17 Nov). Without the funding read, every caller is one.
 */
const announcersOf = (r: Row): Hex[] => {
  const ann = (r.funding?.announcers ?? []).map((a) => a.toLowerCase());
  const moved = new Set((r.funding?.payers ?? []).map((a) => a.toLowerCase()).filter((a) => !ann.includes(a)));
  return [...new Set([...ann, ...r.announcements.map((h) => h.caller.toLowerCase())])].filter((a) => !moved.has(a)) as Hex[];
};

/** Past withdrawals for H3: being read, read, could not be read, or not read because Blockscout is off in Settings. */
type HistoryState = 'loading' | 'ok' | 'failed' | 'off' | 'partial';

/** What the scans in this tab found on each network, for H3 (0.2.20, lib/collector.ts). In memory only. */
const scannedNets = new ScanMemory();

function HistoryNote({ state, range }: { state: HistoryState; range: ScanRange | 'stopped' }) {
  // A limited scan leaves older payments out: H3 says "history incomplete" (scanCoverage), and this says why.
  const partial =
    range === 'stopped' ? (
      <p className="warn-text small" data-testid="scan-stopped">
        The scan was stopped before it finished. Payments of yours it did not reach, and where they went, are not in the
        collector check. Scan again and let it finish for a full check.
      </p>
    ) : range !== 'all' ? (
      <p className="warn-text small">
        This scan covered the last {range} days only. Older payments of yours, and where they went, are not in the collector
        check. Choose Everything and scan again for a full check.
      </p>
    ) : null;
  if (state === 'loading')
    return (
      <>
        <p className="busy small">Loading past withdrawals for the collector check…</p>
        {partial}
      </>
    );
  if (state === 'partial')
    return (
      <>
        <p className="warn-text small" data-testid="history-partial">
          Another network scanned in this tab has not finished loading its history, so the collector check may miss a link
          there. Scan that network again and let it finish for a full check.
        </p>
        {partial}
      </>
    );
  if (state === 'failed')
    return (
      <>
        <p className="warn-text small">Could not load past withdrawals; the collector check only knows this session. {SET_RPC}</p>
        {partial}
      </>
    );
  if (state === 'off')
    return (
      <>
        <p className="warn-text small">
          Past withdrawals come from Blockscout, which is off in Settings; the collector check only knows this session.
        </p>
        {partial}
      </>
    );
  return partial;
}

function Payments(props: {
  net: Net;
  rpc: string;
  source: 'blockscout' | 'rpc';
  client: ReturnType<typeof publicClientFor>;
  wallet: WalletInfo | null;
  account: Address | null;
  keys: WalletKeys;
  handle: string;
  setHandle: (h: string) => void;
}) {
  const { net, client, keys, source } = props;
  const [days, setDays] = useState<ScanRange>(DEFAULT_SCAN_RANGE);
  const [scanned, setScanned] = useState<ScanRange | 'stopped'>(DEFAULT_SCAN_RANGE); // the range the shown results came from
  const [receiptFor, setReceiptFor] = useState<string | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  // withdrawals of this session and transfers rebuilt from chain history after each scan, with the payment address each
  // came from (0.2.20, bug bounty 17 Nov): what a payment sent itself is no "other payment" when it is withdrawn again
  const [used, setUsed] = useState<Transfer[]>([]);
  const [past, setPast] = useState<Transfer[]>([]);
  const [history, setHistory] = useState<HistoryState>('loading');
  const meta = useMemo(() => metaAddressOf(keys), [keys]);
  /** H3 for one payment: its own and every other payment address, and where the others went, on every network scanned here. */
  const collectorFor = (r: Row, list: Row[]) => {
    const c = collectorInput(scannedNets, meta, net.key, r.stealthAddress, list.map((x) => x.stealthAddress), [...past, ...used]);
    return { own: c.own, used: c.used, partial: c.othersIncomplete.length > 0 };
  };
  // generation of the scan whose results are on screen: an older scan's or history load's late result is dropped (H3)
  const gen = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const histAbort = useRef<AbortController | null>(null);
  const scanning = !!abort.current && progress !== null && rows === null;

  useEffect(() => () => histAbort.current?.abort(), []);

  /** Everything about the given payments read again from the chain; the rows are not replaced here. */
  const readRows = useCallback(
    async (list: Row[]): Promise<Row[]> => {
      const bal = await balancesOf(client, list.map((r) => r.stealthAddress));
      // What reached each address and who sent it, from the chain (0.2.9). Announcement metadata may be short, and any
      // later announcement for the same address can claim any asset and amount, so it never decides the asset, the
      // amount shown as sent or the payer. Blockscout (when on) lists ETH that arrived through a contract.
      // `client` here is the private client (privateClientFor): these reads never go on to the wallet's provider
      const bs = source === 'blockscout' && net.blockscout ? net.blockscout : null;
      // with Blockscout on, also what each address signed (a spent address must add up exactly) and every token sent
      // to it at any block (0.2.11); without it the node is read from the Announcer's start for tokens
      const reader = fundingReaderFor(client, bs ? blockscoutIncoming(bs) : null, bs ? { explorerOut: blockscoutOutgoing(bs), explorerTokens: blockscoutTokensIn(bs) } : undefined);
      const fundings = await readFunding(
        reader,
        list.map((r) => ({
          address: r.stealthAddress,
          announcements: r.announcements,
          // a claimed token is only a candidate: it shows when the address holds it, and is checked like any other
          claimedTokens: r.announcements.flatMap((h) => {
            const c = claimOf(h.metaParsed);
            return c?.kind === 'token' ? [c.token] : [];
          }),
        })),
        { startBlock: net.announcerStartBlock },
      ).catch((): Record<string, Funding> => ({}));
      const tokenReader = tokenReaderFor(client);
      const withTokens = await Promise.all(
        list.map(async (r0): Promise<Row> => {
          const k = r0.stealthAddress.toLowerCase();
          const funding = fundings[k];
          const view = paymentView(r0.announcements, funding);
          // the row stands on the announcement whose claim matches the chain, else the earliest one
          let r: Row = { ...r0, ...r0.announcements[view.primary], announcements: r0.announcements, balance: bal[k], funding, view, unpaid: view.unpaid };
          if (r.timestamp === undefined) {
            const blk = await client.getBlock({ blockNumber: r.blockNumber }).catch(() => null);
            if (blk) r = { ...r, timestamp: Number(blk.timestamp) * 1000 };
          }
          // the timing check counts from when the funds arrived, read from the chain, not from the announcement (0.2.10)
          const arrived = arrivalBlock(funding);
          if (arrived !== null) {
            const at =
              arrived === r.blockNumber && r.timestamp !== undefined
                ? r.timestamp
                : await client
                    .getBlock({ blockNumber: arrived })
                    .then((b) => Number(b.timestamp) * 1000)
                    .catch(() => undefined);
            // a failed read is recorded: the announcement's time is no stand-in for when the funds came (bug bounty 8 Nov)
            r = at !== undefined ? { ...r, receivedAt: at } : { ...r, receivedAtUnknown: true };
          }
          // every token the address holds: a contract at its address and a standard Transfer log for it are confirmed
          // before Withdraw is offered for it (0.2.8)
          const held = (funding?.held ?? []).filter((h) => (h.balance ?? 0n) > 0n);
          const found = await Promise.all(
            held.map(async (h): Promise<TokenRow | null> => {
              const near = funding?.tokens.find((t) => t.token === h.token)?.blockNumber ?? view.firstBlock;
              const [t, check] = await Promise.all([
                tokenInfo(client, h.token, r.stealthAddress).catch(() => undefined),
                checkToken(tokenReader, h.token, r.stealthAddress, near).catch((): TokenCheck => ({ hasCode: null, standardTransfer: null })),
              ]);
              // a balanceOf that fails is unknown, not zero (0.2.12): the balance the funding read found (above zero) stands
              if (!t) return null;
              const balance = t.balance ?? h.balance ?? 0n;
              return { address: h.token, symbol: t.symbol, formatted: t.balance === null ? formatUnits(balance, t.decimals) : t.formatted, balance, check };
            }),
          );
          const claimed = claimOf(r.metaParsed);
          const tokens = orderTokens(
            found.filter((t): t is TokenRow => !!t),
            funding,
            view.matched && claimed?.kind === 'token' ? claimed.token : null,
          );
          return { ...r, tokens, token: tokens[0] };
        }),
      );
      return withTokens;
    },
    [client, net, source],
  );

  const refresh = useCallback(
    async (list: Row[]): Promise<Row[]> => {
      const withTokens = await readRows(list);
      setRows(withTokens);
      return withTokens;
    },
    [readRows],
  );

  /**
   * One payment read again right before a withdrawal is signed (0.2.11), so a payment that reached the address after
   * the list was read is checked too. Its row is replaced; null when it could not be read.
   */
  const rereadRow = async (r: Row): Promise<Row | null> => {
    try {
      const [fresh] = await readRows([r]);
      if (!fresh) return null;
      const k = r.stealthAddress.toLowerCase();
      setRows((prev) => (prev ? prev.map((x) => (x.stealthAddress.toLowerCase() === k ? fresh : x)) : prev));
      return fresh;
    } catch {
      return null;
    }
  };

  /**
   * H3 must remember collectors across reloads and devices without storing anything: read where our own payment
   * addresses already sent funds, from public chain history. Addresses that never sent anything are skipped.
   */
  const loadHistory = async (list: Row[], scanGen: number, full: boolean) => {
    histAbort.current?.abort();
    const ctrl = new AbortController();
    histAbort.current = ctrl;
    setPast([]);
    if (source === 'rpc') {
      scannedNets.remember(meta, net.key, [], [], { gen: scanGen, complete: false });
      return setHistory('off');
    }
    setHistory('loading');
    try {
      // Every address that holds or held a payment is read, nonce 0 included: a token can leave an address that never
      // signed anything (permit, transferWithAuthorization, a relayer), so the nonce alone never rules history out.
      // Only an ETH payment that never arrived (unpaid) is skipped.
      const paid = historyAddresses(list);
      // The nonce tells the loader how many transactions the explorer must show, so a lagging explorer reads as
      // "history incomplete", never "unused". A nonce that could not be read (-1) counts as incomplete too (0.2.7).
      const nonces = paid.length ? await noncesOf(client, paid) : {};
      // Token transfers are also read from the node (this client's RPC), from each address's first payment block, so a
      // transfer the explorer has not indexed yet reads as "history incomplete" too, even when the nonce matches.
      const firstBlock: Record<string, bigint> = {};
      for (const r of list) {
        const k = r.stealthAddress.toLowerCase();
        // the earliest announcement or arrival: funds cannot leave before they came
        for (const b of [r.blockNumber, r.view?.firstBlock, ...r.announcements.map((h) => h.blockNumber)])
          if (typeof b === 'bigint' && (firstBlock[k] === undefined || b < firstBlock[k])) firstBlock[k] = b;
      }
      const res = await loadWithdrawalHistory(net, paid, ctrl.signal, nonces, {
        node: historyNodeFor(client), // the private client: never the wallet's provider (0.2.10)
        fromBlock: net.announcerStartBlock,
        firstBlock,
      }, paid); // every payment address must be read, else H3 says "history incomplete"
      if (ctrl.signal.aborted || gen.current !== scanGen) return;
      // merged with what earlier scans of this network found; complete only for a full, finished scan (H3, 11 Dec)
      if (!scannedNets.remember(meta, net.key, list.map((r) => r.stealthAddress), res.history, { gen: scanGen, complete: res.ok && full }))
        return;
      setPast(res.history);
      setHistory(res.ok ? 'ok' : 'failed');
    } catch {
      if (!ctrl.signal.aborted && gen.current === scanGen) {
        scannedNets.remember(meta, net.key, [], [], { gen: scanGen, complete: false });
        setHistory('failed');
      }
    }
  };

  const run = async () => {
    abort.current?.abort();
    histAbort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    setErr('');
    setRows(null);
    setOpen(null);
    setReceiptFor(null);
    setPast([]);
    setHistory('loading');
    setScanned(days);
    setProgress({ checked: 0, found: 0 });
    const scanGen = scannedNets.begin(meta, net.key);
    gen.current = scanGen;
    try {
      const found = await scan(net, client, keys, scanDays(days), source, setProgress, ctrl.signal);
      if (gen.current !== scanGen) return; // a newer scan started meanwhile: its results win
      // a scan stopped before the end found only part of your payments (0.2.19, bug bounty #6): never "complete"
      const stopped = ctrl.signal.aborted;
      if (stopped) setScanned('stopped');
      const list = await refresh(found);
      if (gen.current !== scanGen) return;
      // remembered at once (merged, not replaced), so H3 on another network knows these addresses before their history
      // loads; this network counts as incomplete until its history is in
      scannedNets.remember(meta, net.key, list.map((r) => r.stealthAddress), [], { gen: scanGen, complete: false });
      void loadHistory(list, scanGen, !stopped && days === 'all');
    } catch (e) {
      if (gen.current !== scanGen) return; // a stale scan's error never replaces a newer scan's results
      setErr(`${errText(e)} ${SET_RPC}`);
      setRows([]);
    } finally {
      if (abort.current === ctrl) abort.current = null;
    }
  };

  return (
    <section className="card">
      <div className="k">2 · YOUR PAYMENTS</div>
      <p className="muted">
        The scan reads every announcement on {net.label} and tests each one on this device. Nobody learns which ones are yours.
      </p>
      <div className="row">
        <select className="input small" value={days} onChange={(e) => setDays(e.target.value as ScanRange)} aria-label="How far back">
          {SCAN_RANGES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
        {scanning ? (
          <button className="btn" onClick={() => abort.current?.abort()}>
            Stop
          </button>
        ) : (
          <button className="btn primary" onClick={run}>
            {rows ? 'Scan again' : 'Find my payments'}
          </button>
        )}
      </div>
      {progress ? (
        <p className="busy mono">
          {progress.checked} announcements checked · {progress.found} yours
          {progress.oldest ? ` · back to ${new Date(progress.oldest).toLocaleDateString()}` : ''}
        </p>
      ) : null}
      {progress?.indexLag && progress.indexLag > Number(net.blocksPerDay ?? 7200n) / 24 ? (
        <p className="muted small">
          Blockscout is about {Math.round(progress.indexLag / (Number(net.blocksPerDay ?? 7200n) / 24))} h behind the chain. The newest blocks were read directly from the
          node, so recent payments are included.
        </p>
      ) : null}
      {err ? <p className="err">{err}</p> : null}
      {rows && !rows.length && !err ? <p className="muted">No payments to you in this range yet.</p> : null}
      {rows?.length ? (
        <ul className="pays">
          {rows.map((r) => (
            <li key={r.stealthAddress} className="pay">
              <div className="pay-main">
                <div>
                  <a className="mono" href={net.explorer ? `${net.explorer}/address/${r.stealthAddress}` : undefined} target="_blank" rel="noreferrer">
                    {short(r.stealthAddress)}
                  </a>
                  <div className="muted small">
                    {r.timestamp ? new Date(r.timestamp).toLocaleString() : `block ${r.blockNumber}`}
                    {/* amounts come from the chain; an announcement's own figure is only ever shown as claimed (0.2.9) */}
                    {r.view && r.view.sentWei > 0n ? ` · sent ${eth(r.view.sentWei)} ${net.chain.nativeCurrency.symbol}` : ''}
                    {r.unpaid && r.view?.claimedWei ? ` · claimed ${eth(r.view.claimedWei)} ${net.chain.nativeCurrency.symbol}` : ''}
                  </div>
                  {r.unpaid ? (
                    <div className="warn-text small">The sender announced this payment but has not sent the {net.chain.nativeCurrency.symbol} yet.</div>
                  ) : null}
                  {r.view?.multi ? (
                    <div className="warn-text small" data-testid="multi-announcement">
                      {MULTI_ANNOUNCEMENT}
                    </div>
                  ) : null}
                  {r.view?.assetUnknown ? (
                    <div className="warn-text small" data-testid="asset-unknown">
                      {ASSET_UNKNOWN[r.view.assetUnknown]}
                    </div>
                  ) : null}
                </div>
                <div className="pay-right">
                  <div className="mono">{r.balance !== undefined && r.balance >= 0n ? `${eth(r.balance)} ${net.chain.nativeCurrency.symbol}` : '…'}</div>
                  {(r.tokens ?? []).map((t) => (
                    <div key={t.address}>
                      <div className="mono small">
                        {t.formatted} {t.symbol}
                      </div>
                      {tokenFlagged(t) ? (
                        <div className="warn-text small" data-testid="token-warning">
                          {NON_STANDARD_TOKEN}
                        </div>
                      ) : null}
                    </div>
                  ))}
                  <button
                    className="btn small"
                    disabled={(!r.balance || r.balance <= 0n) && !tokenOffered(r.token)}
                    onClick={() => setOpen(open === r.stealthAddress ? null : r.stealthAddress)}
                  >
                    {open === r.stealthAddress ? 'Close' : 'Withdraw'}
                  </button>
                  {/* a receipt needs a plain ETH payment to the address found on chain, whatever any announcement says */}
                  {r.view?.receiptTx && !r.unpaid ? (
                    <button
                      className="btn small"
                      data-testid="receipt-btn"
                      onClick={() => setReceiptFor(receiptFor === r.stealthAddress ? null : r.stealthAddress)}
                    >
                      {receiptFor === r.stealthAddress ? 'Close receipt' : 'Receipt'}
                    </button>
                  ) : null}
                </div>
              </div>
              {receiptFor === r.stealthAddress ? (
                <ReceiptMaker
                  net={net}
                  client={client}
                  keys={keys}
                  row={r}
                  useExplorer={source === 'blockscout'}
                  handle={props.handle}
                  setHandle={props.setHandle}
                />
              ) : null}
              {open === r.stealthAddress ? (
                <Withdraw
                  {...props}
                  row={r}
                  {...(({ own, used }) => ({ own, used }))(collectorFor(r, rows))}
                  otherPayers={rows.filter((x) => x.stealthAddress !== r.stealthAddress).flatMap((x) => x.funding?.payers ?? [])}
                  history={history === 'ok' && collectorFor(r, rows).partial ? 'partial' : history}
                  range={scanned}
                  onRefresh={async () => {
                    if (rows) await refresh(rows);
                  }}
                  reread={() => rereadRow(r)}
                  onDone={(to) => {
                    setUsed((u) => [...u, { from: r.stealthAddress, to }]);
                    scannedNets.withdrawal(meta, net.key, { from: r.stealthAddress, to });
                    refresh(rows);
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function Withdraw(props: {
  net: Net;
  rpc: string;
  /** Where announcements and the Registry are read: with 'rpc' nothing goes to Blockscout (0.2.17). */
  source: 'blockscout' | 'rpc';
  client: ReturnType<typeof publicClientFor>;
  wallet: WalletInfo | null;
  account: Address | null;
  keys: WalletKeys;
  row: Row;
  own: Hex[];
  /** The funding payers of every other payment in the list (0.2.10, H5: gas from one of them links the two). */
  otherPayers?: Hex[];
  used: Hex[];
  history: HistoryState;
  range: ScanRange | 'stopped';
  onRefresh: () => Promise<void>;
  /** This payment read again from the chain (0.2.11); null = could not be read. */
  reread: () => Promise<Row | null>;
  onDone: (to: Hex) => void;
}) {
  const { net, rpc, client, account, keys, row, own, used, history, range, source, onDone } = props;
  const [to, setTo] = useState('');
  const [rereading, setRereading] = useState(false);
  const [quote, setQuote] = useState<WithdrawQuote | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [tx, setTx] = useState<Hex | null>(null);
  const [txState, setTxState] = useState<'pending' | 'confirmed' | 'failed' | 'unconfirmed'>('pending');
  // the timing check uses the chain's clock, not this device's (0.2.19, bug bounty #45): a wrong system clock hid or
  // invented the "less than an hour ago" warning. The newest block's time, plus the time since it was read.
  const [chainClock, setChainClock] = useState<{ chain: number; local: number } | null>(null);
  useEffect(() => {
    let live = true;
    client
      .getBlock({ blockTag: 'latest' })
      .then((b) => live && setChainClock({ chain: Number(b.timestamp) * 1000, local: Date.now() }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, row.stealthAddress]);
  const chainNow = () => (chainClock ? chainClock.chain + (Date.now() - chainClock.local) : Date.now());
  // H1 (0.2.15, bug bounty 8 Nov): every wallet that published this meta-address in the Registry, not only the key
  // wallet and the connected one. Read once per network and keys. Since 0.2.18 an unread list is null, not empty: H1
  // then cannot rule out a registrant and Withdraw stays locked (fail closed), with a Try again.
  const [regs, setRegs] = useState<Hex[] | null>(null);
  const [regState, setRegState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [regTry, setRegTry] = useState(0);
  useEffect(() => {
    let live = true;
    setRegs(null);
    setRegState('loading');
    registrantsCached(net, metaAddressOf(keys), source, client).then((r) => {
      if (!live) return;
      setRegs(r);
      setRegState(r ? 'ok' : 'failed');
    });
    return () => {
      live = false;
    };
  }, [net, keys, source, client, regTry]);
  // Read over the node (RPC networks, Read from: RPC, or when the list failed): each destination and gas sender is
  // checked against the Registry directly (0.2.18, bug bounty 11 Nov).
  const registryDirect = source === 'rpc' || !net.blockscout || regState === 'failed';
  // 0.2.19 (bug bounty #34): the direct Registry check runs on every network and source, not only over RPC: a destination
  // or gas sender with a meta-address in the Registry blocks even when the registrant list came from Blockscout
  const [registered, setRegistered] = useState<Record<string, boolean | null>>({});
  const asked = useRef(new Set<string>());
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    asked.current = new Set();
    setRegistered({});
  }, [net, client]);
  const gasAddrs = useMemo(() => gasSenders(row.funding) ?? [], [row.funding]);
  const lookup = useMemo(() => {
    const d = to.trim();
    const base = [...(isAddress(d) ? [d] : []), ...gasAddrs];
    // both forms of each address (0.2.19, bug bounty #61, #118)
    return [...new Set([...base, ...base.map((a) => l1Of(a))].map((a) => a.toLowerCase()))];
  }, [to, gasAddrs]);
  useEffect(() => {
    const missing = lookup.filter((a) => !asked.current.has(a));
    if (!missing.length) return;
    for (const a of missing) asked.current.add(a);
    const gen = generation.current;
    registeredMap(client, missing).then((m) => {
      if (gen === generation.current) setRegistered((r) => ({ ...r, ...m }));
    });
  }, [lookup, client, regTry]);
  const retryRegistry = () => {
    for (const [a, v] of Object.entries(registered)) if (v === null) asked.current.delete(a);
    setRegistered((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)));
    setRegTry((n) => n + 1);
  };

  // H2 needs every payer, read from the chain (0.2.9): the senders of the transactions and Transfer logs that funded
  // this address, and the caller and sender of every announcement for it. Until all of them are known, the policy
  // keeps Withdraw locked (fail safe). The announcement alone never decides it: anyone can announce for an address.
  const funding = row.funding;
  const payerKnown = !rereading && funding?.payersKnown === true;
  // the asset comes from the chain too: the token Withdraw offers is one the address holds, whatever any announcement says
  const isToken = !!row.token && row.token.balance > 0n;
  /** The checks for one reading of this payment: the one shown, and the one read again right before signing. */
  const checksFor = (r: Row, known: boolean, reg: Record<string, boolean | null> = registered): Check[] => {
    const tok = !!r.token && r.token.balance > 0n;
    return withdrawChecks({
      destination: to.trim(),
      stealthAddress: r.stealthAddress,
      // H1: the account the keys were made with (0.2.11), and the connected one if it is another (0.2.18: its own text)
      walletAddress: keys.owner,
      wallets: account && account.toLowerCase() !== keys.owner.toLowerCase() ? [account] : [],
      registrants: regs,
      registered: reg,
      payers: [...(r.funding?.payers ?? []), ...r.announcements.map((h) => h.caller)],
      // who only announced this payment, read from the chain: still blocked, but not said to have paid (0.2.20)
      announcers: announcersOf(r),
      payerKnown: known,
      payerViaContract: r.funding?.viaContract === true,
      ownStealthAddresses: own,
      usedDestinations: used,
      // a limited scan range is never complete, for past withdrawals and for our own addresses
      ...scanCoverage(range, history === 'ok'),
      // when the funds arrived (read from the chain), else the announcement's time (0.2.10)
      receivedAt: r.receivedAt ?? r.timestamp,
      receivedAtUnknown: r.receivedAtUnknown === true,
      isToken: tok,
      // what the address received could not be fully read: H5 treats it as a possible token payment
      assetUnknown: r.view?.assetUnknown ?? null,
      token: tok ? (r.token?.check ?? { hasCode: null, standardTransfer: null }) : undefined,
      tokenAddress: tok ? r.token?.address : undefined,
      hasGas: (r.balance ?? 0n) > 0n,
      // who sent the ETH that pays the gas, from the chain (0.2.10): holding ETH is not enough for H5
      gasFrom: known ? gasSenders(r.funding) : null,
      // and who sent it together with a token, compared with your linked wallets only (0.2.20)
      gasBundled: known ? bundledGasSenders(r.funding) : null,
      otherPayers: props.otherPayers ?? [],
      now: chainNow(),
    });
  };
  const checks: Check[] = useMemo(
    () => (to ? checksFor(row, payerKnown) : []),
    [to, row, funding, account, keys, payerKnown, own, used, isToken, history, range, props.otherPayers, regs, registered, registryDirect, chainClock],
  );
  const blocked = blocking(checks);
  const warns = warnings(checks);
  // a confirmation covers the warnings on screen only: when they change, it has to be given again (0.2.11)
  const warnKey = warns.map((w) => `${w.id}|${w.text}`).join('\n');
  useEffect(() => setAck(false), [warnKey]);

  /**
   * Right before signing (0.2.11): this payment is read again from the chain and checked again. Anything that blocks
   * now, a warning that was not on screen, or a change in what Withdraw would send stops it with nothing sent. Returns
   * why, or null to go ahead.
   */
  const freshProblem = async (): Promise<string | null> => {
    const fresh = await props.reread();
    if (!fresh) return 'Could not read this payment address again right before signing. Nothing was sent. Try again in a moment.';
    const freshToken = !!fresh.token && fresh.token.balance > 0n ? fresh.token.address.toLowerCase() : null;
    const shownToken = isToken && row.token ? row.token.address.toLowerCase() : null;
    if (freshToken !== shownToken)
      return 'Stopped before signing, nothing was sent: what this payment address holds changed since it was read. Check it above and try again.';
    // the registry answer for the destination and every gas sender of the fresh reading (0.2.18), read again now for
    // each of them (0.2.20, bug bounty 21 Nov): an answer from when the address was typed, or from earlier in a tab left
    // open, misses a wallet that registered since, such as one that published your meta-address after the page loaded
    // An address the fresh read could not answer for counts as unread (null), never as its older answer.
    const m = await registryNow(client, [to.trim(), ...(gasSenders(fresh.funding) ?? [])], l1Of);
    const reg = { ...registered, ...m };
    for (const a of Object.keys(m)) asked.current.add(a);
    setRegistered((r) => ({ ...r, ...m }));
    return recheck(checks, checksFor(fresh, fresh.funding?.payersKnown === true, reg));
  };

  useEffect(() => {
    setQuote(null);
    setAck(false);
    const d = to.trim();
    if (!isAddress(d)) return;
    let live = true;
    quoteWithdrawETH(client, row.stealthAddress, d)
      .then((q) => live && setQuote(q))
      .catch((e) => live && setErr(errText(e)));
    return () => {
      live = false;
    };
  }, [to, client, row.stealthAddress]);

  const go = async () => {
    if (!quote || blocked) return;
    setErr('');
    setBusy('Reading this payment address again before signing');
    try {
      const why = await freshProblem();
      if (why) {
        setErr(why);
        return setBusy('');
      }
      setBusy('Signing in this tab with the payment key and sending');
      const pk = paymentKeyFor([keys, keys.legacy], row.stealthAddress, row.ephemeralPubKey);
      const fresh = await quoteWithdrawETH(client, row.stealthAddress, to.trim() as Address);
      const h = await withdrawETH(net, rpc, pk, to.trim() as Address, fresh);
      setTx(h);
      setTxState('pending');
      setBusy('Waiting for confirmation');
      // the receipt decides (0.2.19, bug bounty #33): a reverted withdrawal is not "Sent", and one that does not
      // confirm (dropped, evicted, a wait that timed out) is shown as not confirmed, never as sent
      let receipt: { status: 'success' | 'reverted' } | null = null;
      try {
        receipt = await client.waitForTransactionReceipt({ hash: h });
      } catch {
        receipt = null;
      }
      setBusy('');
      if (!receipt) {
        setTxState('unconfirmed');
        setErr(ETH_WITHDRAW_PROBLEM.unconfirmed);
        return;
      }
      if (receipt.status !== 'success') {
        setTxState('failed');
        setErr(ETH_WITHDRAW_PROBLEM.reverted);
        return;
      }
      setTxState('confirmed');
      onDone(to.trim() as Hex);
    } catch (e) {
      setErr(errText(e));
      setBusy('');
    }
  };

  const reread = async () => {
    setRereading(true);
    try {
      await props.onRefresh();
    } finally {
      setRereading(false);
    }
  };
  const registryLoading = regState === 'loading' || lookup.some((a) => registered[a] === undefined);
  const registryNote = checks.some((c) => c.level === 'block' && (c.text === H1_REGISTRY_UNREAD || c.text === H5_REGISTRY_UNREAD)) ? (
    registryLoading ? (
      <p className="busy small">Reading the ERC-6538 registry for H1…</p>
    ) : (
      <p className="warn-text small" data-testid="registry-unread">
        The ERC-6538 registry could not be read for this check, so Withdraw stays locked.{' '}
        <button className="btn small" onClick={retryRegistry}>
          Try again
        </button>{' '}
        If it keeps failing, set another RPC endpoint in Settings.
      </p>
    )
  ) : null;
  const payerOnly = rereading ? (
    <p className="busy small">Reading who paid this address from the chain…</p>
  ) : !payerKnown ? (
    <p className="warn-text small" data-testid="payer-unknown">
      Could not read from the chain who paid this address{funding?.gap ? `: ${FUNDING_GAP[funding.gap]}` : ''}. Withdraw stays
      locked (H2).{' '}
      <button className="btn small" onClick={reread}>
        Try again
      </button>{' '}
      If it keeps failing, choose Blockscout in Settings or set another RPC endpoint.
    </p>
  ) : null;
  const payerNote = registryNote || payerOnly ? (
    <>
      {registryNote}
      {payerOnly}
    </>
  ) : null;

  if (isToken && row.token)
    return (
      <WithdrawToken
        {...props}
        token={row.token}
        checks={checks}
        blocked={blocked}
        warns={warns}
        to={to}
        setTo={setTo}
        payerNote={payerNote}
        freshProblem={freshProblem}
        reread={props.reread}
      />
    );

  return (
    <div className="withdraw">
      <label className="lbl" htmlFor={`to-${row.stealthAddress}`}>
        Send the whole balance to
      </label>
      <input
        id={`to-${row.stealthAddress}`}
        className="input mono"
        placeholder="0x… an address that never touched your public wallet"
        value={to}
        onChange={(e) => setTo(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {checks.length ? (
        <ul className="checks">
          {checks.map((c) => (
            <li key={c.id} className={`chk ${c.level}`}>
              <span className="dot" aria-hidden="true" />
              {c.text}
            </li>
          ))}
        </ul>
      ) : null}
      <HistoryNote state={history} range={range} />
      {tx ? null : payerNote}
      {quote ? (
        <p className="mono small">
          Fee up to {eth(quote.gas * quote.maxFeePerGas, 6)} {net.chain.nativeCurrency.symbol} · you receive {quote.value > 0n ? eth(quote.value, 6) : '0'} {net.chain.nativeCurrency.symbol}
        </p>
      ) : null}
      {quote ? (
        <p className="muted small">The fee is reserved at its maximum, so a tiny remainder can stay on the payment address.</p>
      ) : null}
      {quote && quote.balance > BETA_CAP ? (
        <p className="warn-text small">Beta: this payment is above 0.25 {net.chain.nativeCurrency.symbol}. Consider testing with a small amount first.</p>
      ) : null}
      {warns.length && !blocked ? (
        <label className="ack">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand the warnings above
        </label>
      ) : null}
      <button
        className="btn primary"
        disabled={!quote || quote.value <= 0n || blocked || (warns.length > 0 && !ack) || !!busy || (!!tx && txState !== 'failed') || history === 'loading'}
        onClick={go}
      >
        Withdraw
      </button>
      {busy ? <p className="busy">{busy}</p> : null}
      {tx ? (
        <p className={txState === 'confirmed' ? 'ok small' : 'small'} data-testid="withdraw-tx">
          {txState === 'confirmed' ? 'Sent:' : txState === 'pending' ? 'Sending:' : txState === 'failed' ? 'Failed on chain:' : 'Not confirmed:'}{' '}
          <a className="mono" href={net.explorer ? `${net.explorer}/tx/${tx}` : undefined} target="_blank" rel="noreferrer">
            {short(tx)}
          </a>
        </p>
      ) : null}
      {err ? <p className="err">{err}</p> : null}
    </div>
  );
}

// ------------------------------------------------------------------ Send

const registrantCache = new Map<string, { at: number; list: Promise<Hex[] | null> }>();
/** How long a registrant list read stays in use (0.2.20, bug bounty 21 Nov): a tab left open reads it again after this. */
const REGISTRANTS_TTL_MS = 10 * 60_000;
/** registrantsOf, once per network, read source and meta-address for REGISTRANTS_TTL_MS (before 0.2.20: the page's
 * lifetime); a failed read is asked again next time. With "Read from: RPC" the Registry is read from the node, never
 * from Blockscout (0.2.17, D13). Right before signing, the destination and the gas senders are read from the Registry
 * directly as well, whatever this list says. */
function registrantsCached(net: Net, meta: Hex, source: 'blockscout' | 'rpc', client: ReturnType<typeof publicClientFor>): Promise<Hex[] | null> {
  const k = `${net.key}:${source}:${meta.toLowerCase()}`;
  const held = registrantCache.get(k);
  if (!held || Date.now() - held.at > REGISTRANTS_TTL_MS)
    registrantCache.set(k, {
      at: Date.now(),
      // scheme 1 and scheme 0 (0.2.19, bug bounty #23): a wallet that published this meta-address under either counts
      list: Promise.all(
        [SCHEME_ID, 0n].map((id) => (source === 'rpc' || !net.blockscout ? registrantsOfRpc(net, client, meta, id) : registrantsOf(net, meta, id))),
      ).then(([one, zero]) => {
        const r = one === null || zero === null ? null : ([...new Set([...one, ...zero].map((a) => a.toLowerCase()))] as Hex[]);
        if (r === null) registrantCache.delete(k);
        return r;
      }),
    });
  return registrantCache.get(k)!.list;
}

function readPending(key: string): PendingPayment | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingPayment;
    // optional fields: missing in records saved before the announcement check (Finish then refuses to pay them)
    const opt = (v: unknown, re: RegExp) => v === undefined || (typeof v === 'string' && re.test(v));
    return /^0x[0-9a-fA-F]{40}$/.test(p.stealthAddress) &&
      /^0x[0-9a-fA-F]{64}$/.test(p.announceTx) &&
      /^\d+$/.test(p.amountWei) &&
      opt(p.ephemeralPublicKey, /^0x[0-9a-fA-F]+$/) &&
      opt(p.metadata, /^0x[0-9a-fA-F]*$/) &&
      opt(p.caller, /^0x[0-9a-fA-F]{40}$/) &&
      opt(p.transferTx, /^0x[0-9a-fA-F]{64}$/) &&
      (p.sendingAt === undefined || (typeof p.sendingAt === 'number' && Number.isFinite(p.sendingAt))) &&
      (p.sendNonce === undefined || (typeof p.sendNonce === 'number' && Number.isSafeInteger(p.sendNonce) && p.sendNonce >= 0))
      ? p
      : null;
  } catch {
    return null;
  }
}

function Send(props: {
  net: Net;
  rpc: string;
  client: ReturnType<typeof publicClientFor>;
  walletClient: ReturnType<typeof walletClientFor> | null;
  account: Address | null;
  disabled: boolean;
  initialTo?: string;
  initialAmount?: string;
}) {
  const { net, rpc, client, walletClient, account, disabled } = props;
  const [to, setTo] = useState(props.initialTo ?? '');
  const [amount, setAmount] = useState(props.initialAmount ?? '');
  const [resolved, setResolved] = useState<{ meta: MetaAddress; via: string } | null>(null);
  const [resolving, setResolving] = useState(false);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const [res, setRes] = useState<Partial<SendResult> | null>(null);
  const pendingKey = `eph:pending-payment:${net.key}`;
  const [pending, setPending] = useState<PendingPayment | null>(() => readPending(pendingKey));

  const savePending = (p: PendingPayment | null) => {
    setPending(p);
    try {
      if (p) localStorage.setItem(pendingKey, JSON.stringify(p));
      else localStorage.removeItem(pendingKey);
    } catch {
      /* storage unavailable: the in-page state still holds it */
    }
  };

  // Finish payment is offered only when nothing was sent (the recorded payment, the one-time address) and the
  // announcement still checks out; null while that is being read.
  const [fin, setFin] = useState<FinishCheck | null>(null);
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    if (!pending || step) return;
    let live = true;
    setFin(null);
    checkFinish(client, pending, account ?? undefined).then((c) => {
      if (live) setFin(c);
    });
    return () => {
      live = false;
    };
  }, [pending, step, client, recheck, account]);

  const finish = async () => {
    if (!walletClient || !account || !pending) return;
    const p = pending;
    setErr('');
    try {
      // checks again right before paying, and keeps the payment hash as soon as the wallet returns it
      const transferTx = await finishPayment(
        walletClient,
        client,
        account,
        p,
        (s, tx) => {
          setStep(s);
          if (tx) savePending({ ...p, transferTx: tx });
        },
        // recorded before the wallet is asked, so a closed page never offers to pay again blindly (0.2.19, #51), with
        // the account's next nonce: Finish waits until a transaction with it is mined (0.2.20)
        (nonce) => savePending({ ...p, sendingAt: Date.now(), sendNonce: nonce }),
      );
      setRes({ stealthAddress: p.stealthAddress, announceTx: p.announceTx, transferTx });
      savePending(null);
      setStep('');
    } catch (e) {
      setErr(errText(e));
      setStep('');
      // refused in the wallet, or cancelled there: nothing can be on its way, so Finish may be offered again (0.2.20)
      if (isUserRejection(e) || (e instanceof Error && e.message === PAY_PROBLEM.cancelled)) savePending(p);
    }
  };

  useEffect(() => {
    setResolved(null);
    setErr('');
    const s = to.trim();
    if (!s) return;
    let live = true;
    const t = setTimeout(async () => {
      setResolving(true);
      try {
        const mainRpc = net.key === 'mainnet' && rpc ? rpc : NETS[0].rpc;
        const r = await resolveRecipient(s, client, mainRpc);
        if (live) setResolved(r);
      } catch (e) {
        if (live) setErr(errText(e));
      } finally {
        if (live) setResolving(false);
      }
    }, 450);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [to, client, net, rpc]);

  let wei: bigint | null = null;
  try {
    wei = amount ? parseEther(amount) : null;
  } catch {
    wei = null;
  }

  const go = async () => {
    if (!walletClient || !account || !resolved || !wei || wei <= 0n) return;
    setErr('');
    setRes(null);
    let saved: PendingPayment | null = null;
    try {
      const r = await sendETH(walletClient, client, account, resolved.meta, wei, (s, partial) => {
        setStep(s);
        if (partial) setRes(partial);
        // kept only once the announcement checked out, with what was announced; the payment hash is added as soon as
        // the wallet returns it, so Finish payment is never offered for a payment already sent
        if (partial?.announced && partial.stealthAddress && partial.announceTx) {
          saved = {
            stealthAddress: partial.stealthAddress,
            announceTx: partial.announceTx,
            amountWei: wei.toString(),
            ephemeralPublicKey: partial.ephemeralPublicKey,
            metadata: partial.metadata,
            caller: account,
            transferTx: partial.transferTx,
            // the wallet is asked for the payment now (the step that carries the account's next nonce): without its
            // hash later, Finish waits (0.2.19, #51) until the account has a mined transaction with that nonce (0.2.20)
            ...(s === PAY_STEP && typeof partial.sendNonce === 'number' && !partial.transferTx
              ? { sendingAt: Date.now(), sendNonce: partial.sendNonce }
              : {}),
          };
          savePending(saved);
        }
      });
      setRes(r);
      savePending(null);
      setStep('');
    } catch (e) {
      setErr(errText(e));
      setStep('');
      // the payment was refused in the wallet: nothing can be on its way, so Finish may be offered (0.2.20)
      const last = saved as PendingPayment | null;
      if (last && !last.transferTx && isUserRejection(e)) {
        const { sendingAt: _a, sendNonce: _n, ...rest } = last;
        void _a;
        void _n;
        savePending(rest);
      }
    }
  };

  return (
    <section className="card">
      <div className="k">SEND PRIVATELY</div>
      <p className="muted">
        The receiver gets a brand-new address that only they can find. Your own address stays visible as the sender.
      </p>
      <label className="lbl" htmlFor="send-to">
        To
      </label>
      <input
        id="send-to"
        className="input mono"
        placeholder="st:eth:0x…, an address, or name.eth"
        value={to}
        onChange={(e) => setTo(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {resolving ? <p className="busy small">Looking up…</p> : null}
      {resolved ? <p className="ok small">Stealth meta-address found via {resolved.via}.</p> : null}
      <label className="lbl" htmlFor="send-amount">
        Amount ({net.chain.nativeCurrency.symbol})
      </label>
      <input
        id="send-amount"
        className="input mono"
        inputMode="decimal"
        placeholder="0.01"
        value={amount}
        onChange={(e) => setAmount(e.target.value.replace(',', '.'))}
      />
      {wei && wei > BETA_CAP ? <p className="warn-text small">Beta: consider a smaller amount first.</p> : null}
      <p className="muted small">Two confirmations: the announcement (so the receiver can find it), then the payment.</p>
      <button className="btn primary" disabled={disabled || !resolved || !wei || wei <= 0n || !!step} onClick={go}>
        Send {wei && wei > 0n ? `${amount} ${net.chain.nativeCurrency.symbol}` : ''}
      </button>
      {step ? <p className="busy">{step}</p> : null}
      {res?.stealthAddress ? (
        <div className="result">
          <div className="k">PAYMENT</div>
          <p className="mono small break">One-time address: {res.stealthAddress}</p>
          {res.announceTx ? (
            <p className="mono small">
              Announcement:{' '}
              <a href={net.explorer ? `${net.explorer}/tx/${res.announceTx}` : undefined} target="_blank" rel="noreferrer">
                {short(res.announceTx)}
              </a>
            </p>
          ) : null}
          {res.transferTx ? (
            <p className="mono small">
              Payment:{' '}
              <a href={net.explorer ? `${net.explorer}/tx/${res.transferTx}` : undefined} target="_blank" rel="noreferrer">
                {short(res.transferTx)}
              </a>
            </p>
          ) : null}
          {res.transferTx && !step && !err ? <p className="ok">Done. Only the receiver can find this payment.</p> : null}
        </div>
      ) : null}
      {pending && !step ? (
        <div className="result" data-testid="pending-payment">
          {fin === null ? (
            <>
              <div className="k">UNFINISHED PAYMENT</div>
              <p className="busy small">Checking whether this payment was already sent…</p>
            </>
          ) : fin.offer ? (
            <>
              <div className="k">PAYMENT NOT SENT YET</div>
              <p className="small">
                The announcement is on-chain, but {eth(BigInt(pending.amountWei))} {net.chain.nativeCurrency.symbol} has not reached the one-time address. Finish it
                now: the receiver already knows where to look.
              </p>
              <p className="mono small break">One-time address: {pending.stealthAddress}</p>
              <div className="row">
                <button className="btn primary" disabled={disabled || !walletClient} onClick={finish}>
                  Finish payment: send {eth(BigInt(pending.amountWei))} {net.chain.nativeCurrency.symbol}
                </button>
                <button className="btn small" onClick={() => savePending(null)}>
                  Discard
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="k">
                {fin.why === 'paid' || fin.why === 'funded'
                  ? 'PAYMENT ALREADY SENT'
                  : fin.why === 'pending' || fin.why === 'sending'
                    ? 'PAYMENT WAITING TO CONFIRM'
                    : 'PAYMENT NOT FINISHED'}
              </div>
              <p className="small">{fin.message}</p>
              <p className="mono small break">One-time address: {pending.stealthAddress}</p>
              {pending.transferTx ? (
                <p className="mono small">
                  Payment:{' '}
                  <a href={net.explorer ? `${net.explorer}/tx/${pending.transferTx}` : undefined} target="_blank" rel="noreferrer">
                    {short(pending.transferTx)}
                  </a>
                </p>
              ) : null}
              <div className="row">
                {fin.why === 'pending' || fin.why === 'sending' || fin.why === 'unseen' || fin.why === 'unread' ? (
                  <button className="btn small" onClick={() => setRecheck((n) => n + 1)}>
                    Check again
                  </button>
                ) : null}
                <button className="btn small" onClick={() => savePending(null)}>
                  {fin.why === 'paid' || fin.why === 'funded' ? 'Clear' : 'Discard'}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
      {err ? <p className="err">{err}</p> : null}
    </section>
  );
}

// ------------------------------------------------------------------ Settings

function Settings(props: {
  dev: boolean;
  l2: boolean;
  net: Net;
  setNetKey: (k: string) => void;
  rpc: string;
  setRpc: (v: string) => void;
  source: 'blockscout' | 'rpc';
  setSource: (s: 'blockscout' | 'rpc') => void;
  forget: () => void;
  hasKeys: boolean;
}) {
  const { dev, l2, net, setNetKey, rpc, setRpc, source, setSource, forget, hasKeys } = props;
  // The typed endpoint is a draft: it is checked (URL, then eth_chainId against this network) and only saved when it works.
  const [draft, setDraft] = useState(rpc);
  const [rpcMsg, setRpcMsg] = useState<{ kind: 'ok' | 'err' | 'run'; text: string } | null>(null);
  useEffect(() => setDraft(rpc), [rpc]);
  useEffect(() => setRpcMsg(null), [net.key]);
  const saveRpc = async () => {
    const v = draft.trim();
    if (!v) {
      setRpc('');
      setRpcMsg({ kind: 'ok', text: 'Using the default public endpoint.' });
      return;
    }
    const bad = rpcUrlProblem(v);
    if (bad) return setRpcMsg({ kind: 'err', text: bad });
    setRpcMsg({ kind: 'run', text: 'Checking the endpoint...' });
    const err = await probeRpc(v, net.chain.id, net.label);
    if (err) return setRpcMsg({ kind: 'err', text: err });
    setRpc(v);
    setRpcMsg({ kind: 'ok', text: `Saved. The endpoint answers for ${net.label}.` });
  };
  const dirty = draft.trim() !== rpc;
  return (
    <section className="card">
      <div className="k">SETTINGS</div>
      <label className="lbl" htmlFor="net">
        Network
      </label>
      <select id="net" className="input" value={net.key} onChange={(e) => setNetKey(e.target.value)}>
        {NETS.filter((n) => netVisible(n, { dev, l2 })).map((n) => (
          <option key={n.key} value={n.key}>
            {n.label}
          </option>
        ))}
      </select>
      <label className="lbl" htmlFor="rpc">
        RPC endpoint
      </label>
      <input
        id="rpc"
        className="input mono"
        placeholder={net.rpc}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          setRpcMsg(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void saveRpc();
        }}
        spellCheck={false}
        aria-describedby="rpc-msg"
      />
      <div className="row" style={{ marginTop: 8 }}>
        <button className="btn" data-testid="rpc-save" disabled={!dirty || rpcMsg?.kind === 'run'} onClick={() => void saveRpc()}>
          {draft.trim() ? 'Check and save' : 'Use the default'}
        </button>
        {rpc && draft.trim() && (
          <button
            className="btn"
            data-testid="rpc-default"
            onClick={() => {
              setRpc('');
              setRpcMsg({ kind: 'ok', text: 'Using the default public endpoint.' });
            }}
          >
            Use the default
          </button>
        )}
      </div>
      <p id="rpc-msg" role="status" data-testid="rpc-msg" className={rpcMsg?.kind === 'err' ? 'warn-text small' : 'muted small'}>
        {rpcMsg ? rpcMsg.text : dirty ? 'Not saved yet. Press Check and save.' : rpc ? `Using your endpoint for ${net.label}.` : ''}
      </p>
      <p className="muted small">
        Your RPC provider sees your IP and the addresses this page reads. Use your own node for the most privacy. Leave empty
        for the default public endpoint.
      </p>
      <p className="muted small" data-testid="rpc-trust">
        The withdrawal checks H1 to H5 read the chain through this endpoint: who paid you, where the ETH for gas came from,
        the registry and your past withdrawals. An endpoint that answers falsely can make them pass, so set only one you trust.
      </p>
      <label className="lbl" htmlFor="src">
        Where announcements come from
      </label>
      <select id="src" className="input" value={source} onChange={(e) => setSource(e.target.value as 'blockscout' | 'rpc')}>
        <option value="blockscout">Blockscout public API (fast)</option>
        <option value="rpc">My RPC endpoint (eth_getLogs)</option>
      </select>
      <p className="muted small">
        With Blockscout, this page also reads where your own payment addresses already sent funds, so the collector check (H3)
        works after a reload, and finds ETH that reached them through a contract, so the payer check (H2) can name who paid.
        With your RPC endpoint, it does not: H3 only knows this session, and H2 may stay locked for such a payment.
      </p>
      <div className="row" style={{ marginTop: 18 }}>
        <button className="btn" disabled={!hasKeys} onClick={forget}>
          Forget my keys now
        </button>
      </div>
      <p className="muted small">Keys are also forgotten when you close this tab or switch wallet accounts.</p>
    </section>
  );
}

// ------------------------------------------------------------------ Pay link

/** A link anyone can open to pay this wallet privately. It only works because the wallet is registered (ERC-6538). */
function PayLink({ account }: { account: Address | null }) {
  const [copied, setCopied] = useState(false);
  if (!account) return null;
  const link = `${location.origin}${BASE}?to=${account}`;
  return (
    <div className="paylink">
      <div className="k">SHORT PAY LINK (REGISTRY)</div>
      <p className="muted small">
        Shorter, for your bio. Whoever opens it sends to a fresh one-time address that only you can find. If you have an ENS
        name, you can use it in place of the address: <span className="mono">?to=yourname.eth</span>
      </p>
      <div className="row">
        <code className="mono small break">{link}</code>
        <button
          className="btn small"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(link);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            } catch {
              /* clipboard blocked: the link is visible to copy by hand */
            }
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Withdraw a token payment

function WithdrawToken(props: {
  net: Net;
  rpc: string;
  client: ReturnType<typeof publicClientFor>;
  wallet: WalletInfo | null;
  keys: WalletKeys;
  row: Row;
  onDone: (to: Hex) => void;
  onRefresh: () => Promise<void>;
  checks: Check[];
  blocked: boolean;
  warns: Check[];
  to: string;
  setTo: (v: string) => void;
  history: HistoryState;
  range: ScanRange | 'stopped';
  payerNote: ReactNode;
  token: TokenRow;
  /** Reads the payment again and checks it right before signing (0.2.11): why it must stop, or null. */
  freshProblem: () => Promise<string | null>;
  /** This payment read again from the chain (0.2.12), to list the tokens on the address right before the ETH is sent. */
  reread: () => Promise<Row | null>;
}) {
  const { net, rpc, client, keys, row, onDone, checks, blocked, warns, to, setTo, history, range, payerNote } = props;
  const [quote, setQuote] = useState<Awaited<ReturnType<typeof quoteWithdrawToken>> | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [txs, setTxs] = useState<Hex[]>([]);
  const [kept, setKept] = useState(false);
  // "Sent" only once every transaction confirmed (0.2.19, bug bounty #116 and #26); until then, or after a failure, the
  // hashes are shown as transactions, not as a finished withdrawal
  const [txsDone, setTxsDone] = useState(false);
  // the token the address holds, read from the chain (0.2.9), never the one an announcement names
  const token = props.token.address;
  const more = (row.tokens?.length ?? 0) - 1;

  useEffect(() => {
    setQuote(null);
    setAck(false);
    const d = to.trim();
    if (!isAddress(d)) return;
    let live = true;
    quoteWithdrawToken(client, row.stealthAddress, token, d)
      .then((q) => live && setQuote(q))
      .catch((e) => live && setErr(errText(e)));
    return () => {
      live = false;
    };
  }, [to, client, row.stealthAddress, token]);

  const fee = quote ? quote.gas * quote.maxFeePerGas : 0n;
  const enoughGas = !!quote && quote.ethBalance >= fee;
  // a confirmation covers the warnings on screen only: when they change, it has to be given again (0.2.11)
  const warnKey = warns.map((w) => `${w.id}|${w.text}`).join('\n');
  useEffect(() => setAck(false), [warnKey]);

  const go = async () => {
    if (!quote || blocked || !enoughGas) return;
    setErr('');
    setTxsDone(false);
    setKept(false);
    const dest = to.trim() as Address;
    let moved = false;
    try {
      setBusy('Reading this payment address again before signing');
      const why = await props.freshProblem();
      if (why) {
        setErr(why);
        return setBusy('');
      }
      const pk = paymentKeyFor([keys, keys.legacy], row.stealthAddress, row.ephemeralPubKey);
      setBusy(`Sending ${props.token.symbol}, signed in this tab with the payment key`);
      const fresh = await quoteWithdrawToken(client, row.stealthAddress, token, dest);
      const balanceOf = (t: Address) =>
        client.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [row.stealthAddress] }) as Promise<bigint>;
      // the ETH left over from gas follows only once the token has left, and only after the last token (0.2.11). The
      // tokens on the address are listed again right now, not from the scan: one that arrived since keeps its gas (0.2.12)
      const done = await withdrawTokenThenRest(
        {
          sendToken: () => withdrawToken(net, rpc, pk, dest, fresh),
          waitFor: (hash) => client.waitForTransactionReceipt({ hash }),
          tokenBalance: () => balanceOf(token),
          otherTokens: () =>
            otherTokensLeft(
              async () => {
                const now = await props.reread();
                if (!now) return null;
                return [
                  ...(row.tokens ?? []).map((t) => t.address),
                  ...(now.tokens ?? []).map((t) => t.address),
                  ...(now.funding?.held ?? []).filter((h) => h.balance === null || h.balance > 0n).map((h) => h.token),
                ];
              },
              token,
              balanceOf,
            ),
          quoteRest: () => quoteWithdrawETH(client, row.stealthAddress, dest),
          sendRest: (rest) => withdrawETH(net, rpc, pk, dest, rest),
          onStep: (s, hs) => {
            setBusy(s);
            setTxs(hs);
          },
          onMoved: () => {
            moved = true;
          },
        },
        fresh.amount,
      );
      setTxs(done.txs);
      setTxsDone(true);
      setKept(done.rest === 'kept');
      setBusy('');
      onDone(dest as Hex);
    } catch (e) {
      setErr(errText(e));
      setBusy('');
      // the token may already be there: H3 must know, even if a later step failed (0.2.11: not when it never left)
      if (moved || (e instanceof TokenWithdrawStop && e.moved)) onDone(dest as Hex);
      else void props.onRefresh();
    }
  };

  return (
    <div className="withdraw">
      {tokenFlagged(props.token) ? <p className="warn-text small">{NON_STANDARD_TOKEN}</p> : null}
      {more > 0 ? (
        <p className="muted small">
          This address holds {more + 1} tokens. This sends {props.token.symbol} first; the next one shows here after it. The {net.chain.nativeCurrency.symbol}
          for gas stays on the address until the last one is sent.
        </p>
      ) : null}
      <label className="lbl" htmlFor={`to-${row.stealthAddress}`}>
        Send the whole {props.token.symbol} balance to
      </label>
      <input
        id={`to-${row.stealthAddress}`}
        className="input mono"
        placeholder="0x… an address that never touched your public wallet"
        value={to}
        onChange={(e) => setTo(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {checks.length ? (
        <ul className="checks">
          {checks.map((c) => (
            <li key={c.id} className={`chk ${c.level}`}>
              <span className="dot" aria-hidden="true" />
              {c.text}
            </li>
          ))}
        </ul>
      ) : null}
      <HistoryNote state={history} range={range} />
      {txs.length ? null : payerNote}
      {quote ? (
        <p className="mono small">
          {props.token.formatted} {props.token.symbol} · fee up to {eth(fee, 6)} {net.chain.nativeCurrency.symbol}, paid
          from the {eth(quote.ethBalance, 6)} {net.chain.nativeCurrency.symbol} already on this payment
        </p>
      ) : null}
      {quote && !enoughGas ? (
        <p className="warn-text small">
          This payment has too little {net.chain.nativeCurrency.symbol} for the fee. Do not top it up from a wallet linked to you (H5).
        </p>
      ) : null}
      {warns.length && !blocked ? (
        <label className="ack">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand the warnings above
        </label>
      ) : null}
      <button
        className="btn primary"
        disabled={!quote || !enoughGas || blocked || (warns.length > 0 && !ack) || !!busy || txs.length > 0 || history === 'loading'}
        onClick={go}
      >
        Withdraw
      </button>
      {busy ? <p className="busy">{busy}</p> : null}
      {kept ? (
        <p className="muted small" data-testid="gas-kept">
          The {net.chain.nativeCurrency.symbol} stays on this payment address to pay the gas of its next token. Close this and open Withdraw again to send
          that one; the {net.chain.nativeCurrency.symbol} left after the last token goes with it.
        </p>
      ) : null}
      {txs.length ? (
        <p className={txsDone ? 'ok small' : 'small'} data-testid="withdraw-token-txs">
          {txsDone ? 'Sent:' : 'Transactions:'}{' '}
          {txs.map((h) => (
            <a key={h} className="mono" href={net.explorer ? `${net.explorer}/tx/${h}` : undefined} target="_blank" rel="noreferrer">
              {short(h)}{' '}
            </a>
          ))}
        </p>
      ) : null}
      {err ? <p className="err">{err}</p> : null}
    </div>
  );
}

// ------------------------------------------------------------------ Share helpers

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false; // clipboard blocked: the text is on screen to copy by hand
  }
}

/** True when the native share sheet can carry an image (mostly phones). */
function useCanShareFiles() {
  const [can, setCan] = useState(false);
  useEffect(() => {
    try {
      const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
      const probe = new File([new Uint8Array(1)], 'probe.png', { type: 'image/png' });
      setCan(!!nav.share && !!nav.canShare && nav.canShare({ files: [probe] }));
    } catch {
      setCan(false);
    }
  }, []);
  return can;
}

const xIntent = (text: string, url: string) =>
  `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;

// ------------------------------------------------------------------ Pay me privately (share card, no registry needed)

/**
 * The link creators and KOLs share: it opens Send with this meta-address filled in, so every payment lands on a new
 * one-time address. Nothing on-chain ties it to the wallet that made the keys. Comes with a bio line and a card.
 */
function PayCard({ uri, handle, setHandle }: { uri: string; handle: string; setHandle: (h: string) => void }) {
  const [copied, setCopied] = useState<'' | 'link' | 'bio'>('');
  const [img, setImg] = useState('');
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const canShare = useCanShareFiles();
  const link = uri ? `${location.origin}${BASE}?to=${uri}` : '';
  const h = normalizeHandle(handle);

  useEffect(() => {
    let live = true;
    setImg('');
    canvas.current = null;
    if (!link) return;
    (async () => {
      const qr = await QRCode.toDataURL(link, { margin: 1, width: 380, color: { dark: '#0B0B0B', light: '#F4F4F0' } }).catch(() => '');
      const c = await drawPayCard(h ?? '', qr, `${BASE}mark.png`);
      if (!live) return;
      canvas.current = c;
      setImg(c.toDataURL('image/png'));
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [link, h]);

  if (!uri) return null;
  const bio = `paid privately: ${link}\nevery payment lands on a new address.`;
  const post = 'pay me privately: every payment lands on a new one-time address that only I can find.';
  const copy = async (what: 'link' | 'bio', text: string) => {
    if (await copyText(text)) {
      setCopied(what);
      setTimeout(() => setCopied(''), 1500);
    }
  };
  return (
    <div className="paylink paycard" data-testid="pay-card">
      <div className="k">PAY ME PRIVATELY</div>
      <p className="small">
        For creators and KOLs. Put this link in your bio or send it to whoever pays you. Every payment lands on a new
        one-time address that only you can find, and your main wallet stays out of it. It works without the registry.
      </p>
      <code className="mono small break" data-testid="meta-pay-link">
        {link}
      </code>
      <div className="row">
        <button className="btn small primary" data-testid="copy-pay-link" onClick={() => copy('link', link)}>
          {copied === 'link' ? 'Copied' : 'Copy link'}
        </button>
        <button className="btn small" data-testid="copy-bio" onClick={() => copy('bio', bio)}>
          {copied === 'bio' ? 'Copied' : 'Copy bio line'}
        </button>
        <a className="btn small" href={xIntent(post, link)} target="_blank" rel="noreferrer">
          Post on X
        </a>
      </div>
      <label className="lbl" htmlFor="pay-handle">
        Your handle on the card and on receipts (optional)
      </label>
      <input
        id="pay-handle"
        className="input mono"
        placeholder="@yourname"
        value={handle}
        maxLength={41}
        onChange={(e) => setHandle(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {handle && !h ? <p className="warn-text small">Letters, digits, _ . and - only, up to 40.</p> : null}
      {img ? (
        <img className="share-img" src={img} alt="Pay me privately card with a QR code of your link" data-testid="pay-card-img" />
      ) : null}
      <div className="row">
        <button
          className="btn small"
          disabled={!img}
          onClick={() => canvas.current && downloadCanvas(canvas.current, 'ephemeral-pay-me-privately.png')}
        >
          Download card
        </button>
        {canShare ? (
          <button
            className="btn small"
            disabled={!img}
            onClick={() => canvas.current && shareCanvas(canvas.current, 'ephemeral-pay-me-privately.png', `${post} ${link}`)}
          >
            Share card
          </button>
        ) : null}
      </div>
      <p className="muted small">Short on space in your bio? The registry link below is shorter, if you register.</p>
    </div>
  );
}

// ------------------------------------------------------------------ Unlinked Receipt (one received payment, signed)

function ReceiptMaker(props: {
  net: Net;
  client: ReturnType<typeof publicClientFor>;
  keys: WalletKeys;
  row: Row;
  useExplorer: boolean;
  handle: string;
  setHandle: (h: string) => void;
}) {
  const { net, client, keys, row, useExplorer, handle, setHandle } = props;
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [askTx, setAskTx] = useState(false);
  const [manual, setManual] = useState('');
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [img, setImg] = useState('');
  const [copied, setCopied] = useState(false);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const canShare = useCanShareFiles();
  const h = normalizeHandle(handle);

  // the signature covers the handle: a new handle needs a new receipt
  useEffect(() => {
    setReceipt(null);
    setImg('');
    canvas.current = null;
  }, [h]);

  const make = async () => {
    if (!h) return;
    setErr('');
    setReceipt(null);
    setImg('');
    try {
      setBusy('Finding the payment on chain');
      let p: Payment | null;
      if (askTx && manual.trim()) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(manual.trim())) {
          setErr('A transaction hash is 0x followed by 64 hex characters.');
          return;
        }
        p = await confirmPayment(client, manual.trim() as Hex, row.stealthAddress);
        if (!p) {
          setErr('That transaction is not a successful direct ETH payment to this address.');
          return;
        }
      } else {
        // the plain ETH payment found on chain first (0.2.9), then the search around the announcement
        p = row.view?.receiptTx ? await confirmPayment(client, row.view.receiptTx, row.stealthAddress) : null;
        if (!p) p = await findPayment(client, net, row.stealthAddress, row.blockNumber, useExplorer);
        if (!p) {
          setAskTx(true);
          setErr('Could not find the payment transaction near its announcement. Paste the payment transaction hash below.');
          return;
        }
      }
      setBusy('Signing in this tab with the one-time address key');
      const pk = paymentKeyFor([keys, keys.legacy], row.stealthAddress, row.ephemeralPubKey);
      const r = await signReceipt(pk, fieldsFor(net.chain.id, h, row.stealthAddress, row.txHash, p));
      setReceipt(r);
      const c = await drawReceiptCard(r, `${BASE}mark.png`);
      canvas.current = c;
      setImg(c.toDataURL('image/png'));
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy('');
    }
  };

  // the receipt page lives on the main site only: from app.ephemeral.money a link to its own host was a 404 (bug bounty,
  // 4 Nov). Any ephemeral.money host links to the apex; a local build keeps its own origin.
  const receiptOrigin = /(^|\.)ephemeral\.money$/.test(location.hostname) ? 'https://ephemeral.money' : location.origin;
  const url = receipt ? receiptUrl(receiptOrigin, receipt) : '';
  const post = receipt
    ? `unlinked receipt: received ${formatEthExact(receipt.amountWei)} ETH on a one-time address. verified onchain, main wallet not shown. get your own private link:`
    : '';
  const file = receipt ? `ephemeral-receipt-${receipt.date}.png` : 'ephemeral-receipt.png';

  return (
    <div className="receipt" data-testid="receipt-maker">
      <div className="k">UNLINKED RECEIPT</div>
      <p className="small">
        Prove you received this payment without showing your main wallet. The one-time address signs your handle in this
        tab, and anyone can check the receipt against the chain. Nothing is sent from the address.
      </p>
      <label className="lbl" htmlFor={`rh-${row.stealthAddress}`}>
        Your handle
      </label>
      <input
        id={`rh-${row.stealthAddress}`}
        className="input mono"
        placeholder="@yourname"
        value={handle}
        maxLength={41}
        onChange={(e) => setHandle(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {handle && !h ? <p className="warn-text small">Letters, digits, _ . and - only, up to 40.</p> : null}
      <p className="warn-text small">
        A receipt ties your handle to this one-time address. Withdraw from it only to a fresh address (the policy stays
        on). The payment itself is public on chain: an explorer shows who sent it.
      </p>
      {askTx ? (
        <>
          <label className="lbl" htmlFor={`rt-${row.stealthAddress}`}>
            Payment transaction hash
          </label>
          <input
            id={`rt-${row.stealthAddress}`}
            className="input mono"
            placeholder="0x…"
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </>
      ) : null}
      <button className="btn primary" data-testid="make-receipt" disabled={!h || !!busy} onClick={make}>
        Make receipt
      </button>
      {busy ? <p className="busy">{busy}</p> : null}
      {err ? <p className="err">{err}</p> : null}
      {receipt ? (
        <div className="result" data-testid="receipt-result">
          <p className="ok small">
            Signed: @{receipt.handle} received {formatEthExact(receipt.amountWei)} ETH on a one-time address on{' '}
            {prettyDate(receipt.date)}.
          </p>
          {img ? <img className="share-img" src={img} alt="Unlinked receipt card" data-testid="receipt-img" /> : null}
          <code className="mono small break" data-testid="receipt-link">
            {url}
          </code>
          <div className="row">
            <button
              className="btn small primary"
              onClick={async () => {
                if (await copyText(url)) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }
              }}
            >
              {copied ? 'Copied' : 'Copy link'}
            </button>
            <a className="btn small" href={url} target="_blank" rel="noreferrer" data-testid="receipt-open">
              Check it
            </a>
            <a className="btn small" href={xIntent(post, url)} target="_blank" rel="noreferrer">
              Post on X
            </a>
            <button className="btn small" disabled={!img} onClick={() => canvas.current && downloadCanvas(canvas.current, file)}>
              Download image
            </button>
            {canShare ? (
              <button
                className="btn small"
                disabled={!img}
                onClick={() => canvas.current && shareCanvas(canvas.current, file, `${post} ${url}`)}
              >
                Share image
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ Withdraw policy (what the checks enforce)

function PolicyCard() {
  return (
    <section className="card" data-testid="withdraw-policy">
      <div className="k">WITHDRAW POLICY · ON BY DEFAULT</div>
      <p className="muted small">Every withdrawal from a payment address runs these checks first. Blocked means the Withdraw button stays off.</p>
      <ul className="checks">
        {POLICY.map((p) => (
          <li key={p.id} className={`chk ${p.level === 'fixed' ? 'ok' : p.level}`}>
            <span className="dot" aria-hidden="true" />
            <span>
              <b>
                {p.id === 'time' ? 'Timing' : `${p.id} ${p.title}`} · {p.level === 'block' ? 'blocked' : p.level === 'warn' ? 'warning' : 'fixed'}.
              </b>{' '}
              {p.text}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
