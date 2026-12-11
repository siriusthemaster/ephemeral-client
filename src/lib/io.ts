// Everything that touches a chain or a wallet. Keys stay in memory; nothing here persists them.
import {
  createPublicClient,
  createWalletClient,
  custom,
  erc20Abi,
  fallback,
  formatUnits,
  http,
  isAddress,
  parseEventLogs,
  recoverMessageAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import { normalize } from 'viem/ens';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { ANNOUNCER, REGISTRY, announcerAbi, registryAbi } from './abi';
import { estimateL1Fee } from 'viem/op-stack';
import type { Net } from './chains';
import type { ExplorerIn, ExplorerToken, FundingReader, FundLog } from './funding';
import { traceEthMoves } from './funding';
import type { NodeReader, TokenReader } from './history';
import {
  KEY_MESSAGE_V1,
  SCHEME_ID,
  generateStealthAddress,
  keysFromSignature,
  legacyKeysFromSignature,
  isHighS,
  metadataForETH,
  parseMetaAddress,
  type MetaAddress,
  type StealthKeys,
} from './stealth';

/**
 * Reads for Send (the payer side): the RPC endpoint of Settings, or the default, and the wallet's own
 * provider as a fallback. Never use it for a read that carries the receiver's payment addresses: see privateClientFor.
 */
export function publicClientFor(net: Net, rpc?: string, provider?: EIP1193Provider): PublicClient {
  const transports = [http(rpc || net.rpc, { retryCount: 1 })];
  if (provider && !net.dev) transports.push(custom(provider) as never);
  return createPublicClient({ chain: net.chain, transport: fallback(transports) }) as PublicClient;
}

/**
 * Reads that carry your payment addresses (the scan, balances, nonces, what reached each address, past withdrawals,
 * token checks, withdraw quotes) and the withdrawal itself: only the RPC endpoint of Settings, or the default, never
 * the wallet's provider (0.2.10). Before, a read the endpoint refused (the default public endpoint refuses some
 * eth_getLogs queries without an address) went on silently to the wallet's RPC, with the whole list of your payment
 * addresses in it, so the wallet's provider could tie them to the account it knows. A refused read now fails here and
 * the app says to set an RPC in Settings.
 */
export function privateClientFor(net: Net, rpc?: string): PublicClient {
  return createPublicClient({ chain: net.chain, transport: http(rpc || net.rpc, { retryCount: 1 }) }) as PublicClient;
}

/** Shown when a read that carries your payment addresses fails (0.2.10). */
export const SET_RPC = 'If it keeps failing, set an RPC in Settings (your own node, or an endpoint that answers eth_getLogs).';

const toHexBlock = (n: bigint) => `0x${n.toString(16)}` as Hex;

/**
 * The chain reads of readFunding (funding.ts) over one client. Pass the private client (privateClientFor). `more`: the
 * explorer's lists of what an address signed and of the tokens sent to it (0.2.11), with Blockscout on.
 */
export function fundingReaderFor(
  client: PublicClient,
  explorer: ((address: Hex, signal?: AbortSignal) => Promise<ExplorerIn[]>) | null,
  more?: {
    explorerOut?: ((address: Hex, signal?: AbortSignal) => Promise<Hex[]>) | null;
    explorerTokens?: ((address: Hex, signal?: AbortSignal) => Promise<ExplorerToken[]>) | null;
  },
): FundingReader {
  return {
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    balance: (address) => client.getBalance({ address }),
    nonce: (address) => client.getTransactionCount({ address }),
    getLogs: ({ fromBlock, toBlock, topics }) =>
      client.request({ method: 'eth_getLogs', params: [{ fromBlock: toHexBlock(fromBlock), toBlock: toHexBlock(toBlock), topics }] } as never) as Promise<FundLog[]>,
    tx: (hash) =>
      client
        .getTransaction({ hash })
        .then((t) => ({ from: t.from, to: t.to, value: t.value, blockNumber: t.blockNumber, nonce: t.nonce }))
        .catch(() => null),
    receipt: (hash) =>
      client
        .getTransactionReceipt({ hash })
        .then((r) => ({
          success: r.status === 'success',
          // what the sender paid: gas used at the price paid, and blob gas for a blob transaction
          // the OP-stack L1 data fee is part of what the address paid (0.2.19, bug bounty #110)
          fee:
            r.gasUsed * r.effectiveGasPrice +
            (r.blobGasUsed ?? 0n) * (r.blobGasPrice ?? 0n) +
            (typeof (r as { l1Fee?: unknown }).l1Fee === 'bigint' ? (r as unknown as { l1Fee: bigint }).l1Fee : 0n),
          logs: r.logs.map((l) => ({
            address: l.address,
            topics: l.topics,
            data: l.data,
            blockNumber: l.blockNumber,
            transactionHash: l.transactionHash,
            logIndex: l.logIndex,
            removed: l.removed,
          })),
        }))
        .catch(() => null),
    succeeded: (hash) =>
      client
        .getTransactionReceipt({ hash })
        .then((r) => r.status === 'success')
        .catch(() => null),
    blockTxs: (n) =>
      client
        .getBlock({ blockNumber: n, includeTransactions: true })
        .then((b) => b.transactions.flatMap((t) => (typeof t === 'string' ? [] : [{ hash: t.hash, from: t.from, to: t.to, value: t.value }]))),
    tokenBalance: (token, holder) => client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }) as Promise<bigint>,
    explorer,
    explorerOut: more?.explorerOut ?? null,
    explorerTokens: more?.explorerTokens ?? null,
    // 0.2.18: the balance at a block, and the ETH moves of one transaction from a call trace (nodes without traces throw)
    balanceAt: (address, block) => client.getBalance({ address, blockNumber: block }),
    code: (address) => client.getCode({ address }).then((c) => c ?? '0x'),
    traceTransfers: (hash) =>
      (client.request as (a: { method: string; params: unknown[] }) => Promise<unknown>)({
        method: 'debug_traceTransaction',
        params: [hash, { tracer: 'callTracer' }],
      }).then(traceEthMoves),
  };
}

/** The token check reads (history.ts checkToken) over one client. Pass the private client. */
export function tokenReaderFor(client: PublicClient): TokenReader {
  return {
    getCode: (address) => client.getCode({ address }),
    getLogs: ({ address, fromBlock, toBlock, topics }) =>
      client.request({ method: 'eth_getLogs', params: [{ address, fromBlock: toHexBlock(fromBlock), toBlock: toHexBlock(toBlock), topics }] } as never),
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
  };
}

/** The node behind the H3 log check (history.ts loadWithdrawalHistory) over one client. Pass the private client. */
export function historyNodeFor(client: PublicClient): NodeReader {
  return {
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    // the block reaches the node, so the code a past send's destination had then is read at that block (0.2.15)
    getCode: (address, block) => client.getCode(block === undefined ? { address } : { address, blockNumber: block }),
    getLogs: ({ fromBlock, toBlock, topics }) =>
      client.request({ method: 'eth_getLogs', params: [{ fromBlock: toHexBlock(fromBlock), toBlock: toHexBlock(toBlock), topics }] } as never),
  };
}

export function walletClientFor(net: Net, provider: EIP1193Provider, account: Address): WalletClient {
  return createWalletClient({ chain: net.chain, transport: custom(provider), account });
}

export async function connect(provider: EIP1193Provider): Promise<{ account: Address; chainId: number }> {
  const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as Address[];
  const chainId = Number(await provider.request({ method: 'eth_chainId' }));
  if (!accounts?.length) throw new Error('The wallet returned no account');
  return { account: accounts[0], chainId };
}

export async function switchChain(provider: EIP1193Provider, chainId: number) {
  await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${chainId.toString(16)}` }] });
}

/**
 * The keys of one wallet account (0.2.11). `owner` is the account the signature was checked against: H1 compares
 * destinations with it, not with whatever account is connected later. `legacy` holds the keys an older high-S
 * signature of this wallet gave (null for a low-S one): the scan reads with them too.
 */
export type WalletKeys = StealthKeys & {
  owner: Address;
  legacy: StealthKeys | null;
  /** True when this wallet signed in the high-S form now (0.2.19): only then is the older meta-address worth a notice. */
  signedHigh?: boolean;
};

/** Why the keys were not created. */
export const KEYS_PROBLEM = {
  differ:
    'Your wallet gave two different signatures for the same message, so it could not recreate these keys later. Use a wallet with deterministic signatures (most browser and hardware wallets).',
  signer:
    'The signature did not come from the connected account, so these keys would not belong to it. Check which account your wallet signs with, then create your keys again.',
  switched:
    'The wallet account changed while you were signing, so these keys were not used. Create your keys again with the account you want to receive with.',
} as const;

/**
 * Signs the key message twice. Different keys from the two signatures mean the wallet cannot recreate them, so we
 * stop (two signatures that differ only in the form of s give the same keys since 0.2.11). Both signatures must
 * recover to `account`, and when `current` is given the account still connected after signing must be `account`
 * too (0.2.11): an account switch while the wallet was open used to bind one account's keys to another account.
 */
export async function deriveKeys(wallet: WalletClient, account: Address, current?: () => Address | null | undefined): Promise<WalletKeys> {
  const a = await wallet.signMessage({ account, message: KEY_MESSAGE_V1 });
  const b = await wallet.signMessage({ account, message: KEY_MESSAGE_V1 });
  const ka = keysFromSignature(a);
  const kb = keysFromSignature(b);
  if (ka.spendingPrivateKey !== kb.spendingPrivateKey || ka.viewingPrivateKey !== kb.viewingPrivateKey) throw new Error(KEYS_PROBLEM.differ);
  for (const sig of [a, b]) {
    const signer = await recoverMessageAddress({ message: KEY_MESSAGE_V1, signature: sig }).catch(() => null);
    if (!signer || signer.toLowerCase() !== account.toLowerCase()) throw new Error(KEYS_PROBLEM.signer);
  }
  const now = current ? current() : account;
  if (!now || now.toLowerCase() !== account.toLowerCase()) throw new Error(KEYS_PROBLEM.switched);
  return { ...ka, owner: account, legacy: legacyKeysFromSignature(a) ?? legacyKeysFromSignature(b), signedHigh: isHighS(a) || isHighS(b) };
}

export async function registerKeys(wallet: WalletClient, account: Address, meta: Hex) {
  return wallet.writeContract({
    account,
    chain: wallet.chain,
    address: REGISTRY,
    abi: registryAbi,
    functionName: 'registerKeys',
    args: [SCHEME_ID, meta],
  });
}

/**
 * Waits for a registration and confirms it on chain (0.2.15, bug bounty 8 Nov): the receipt must be a success and carry
 * the Registry's event. A reverted transaction, or one the wallet cancelled, throws: before, any receipt read as done.
 */
export async function waitRegistration(
  client: PublicClient,
  hash: Hex,
  expect?: { registrant: Address; meta: Hex },
): Promise<void> {
  let cancelled = false;
  const r = await client.waitForTransactionReceipt({
    hash,
    onReplaced: (x) => {
      if (x.reason === 'cancelled') cancelled = true;
    },
  });
  if (cancelled) throw new Error('The registration was cancelled in your wallet. Nothing was registered.');
  if (r.status !== 'success' || !r.logs.some((l) => typeof l.address === 'string' && l.address.toLowerCase() === REGISTRY.toLowerCase()))
    throw new Error('The registration failed on chain, so the registry holds no new entry. Nothing was registered: try again.');
  // CLIENT-03 (bug bounty, 11 Dec): a successful receipt with a Registry log is not proof that the registry now holds
  // the meta-address this device derived (a replaced or front-run transaction, another tab, a wallet that rewrote the
  // calldata). Read the registry back at the receipt's block and compare with what was sent.
  if (expect) {
    let onChain: Hex | null;
    try {
      onChain = await registeredMetaAt(client, expect.registrant, r.blockNumber);
    } catch {
      throw new Error('The registration was mined, but the registry could not be read back to confirm it. Check again before sharing your address.');
    }
    if (!onChain || onChain.toLowerCase() !== expect.meta.toLowerCase())
      throw new Error(
        'The registry holds a different meta-address than the one this wallet derived. Do not share it: register again from this device.',
      );
  }
}

/** registeredMeta at a given block (CLIENT-03 read-back). Falls back to latest when the RPC has no state for it. */
async function registeredMetaAt(client: PublicClient, registrant: Address, blockNumber?: bigint): Promise<Hex | null> {
  const read = (bn?: bigint) =>
    client.readContract({
      address: REGISTRY,
      abi: registryAbi,
      functionName: 'stealthMetaAddressOf',
      args: [registrant, SCHEME_ID],
      ...(bn !== undefined ? { blockNumber: bn } : {}),
    }) as Promise<Hex>;
  let m: Hex;
  try {
    m = await read(blockNumber);
  } catch (e) {
    if (blockNumber === undefined) throw e;
    m = await read();
  }
  return m && m !== '0x' ? m : null;
}

export async function registeredMeta(client: PublicClient, registrant: Address): Promise<Hex | null> {
  const m = (await client.readContract({
    address: REGISTRY,
    abi: registryAbi,
    functionName: 'stealthMetaAddressOf',
    args: [registrant, SCHEME_ID],
  })) as Hex;
  return m && m !== '0x' ? m : null;
}

/**
 * For each address (lowercase key): true when it has a stealth meta-address in the ERC-6538 registry, false when the
 * registry was read and it has none, null when the read failed (0.2.18). Used by H1 and H5 when the registrant list
 * cannot be read from an explorer: each destination and gas sender is checked against the registry directly.
 */
export async function registeredMap(client: PublicClient, addrs: readonly string[]): Promise<Record<string, boolean | null>> {
  const uniq = [...new Set(addrs.filter((a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => a.toLowerCase()))];
  const out: Record<string, boolean | null> = {};
  // scheme 1 and scheme 0 (0.2.19, bug bounty #23): a meta-address published under either one counts
  const any = async (a: Address): Promise<boolean> => {
    const [one, zero] = await Promise.all([
      registeredMeta(client, a),
      (client.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'stealthMetaAddressOf', args: [a, 0n] }) as Promise<Hex>).then((m) =>
        m && m !== '0x' ? m : null,
      ),
    ]);
    return one !== null || zero !== null;
  };
  await Promise.all(
    uniq.map(async (a) => {
      out[a] = await any(a as Address).catch(() => null);
    }),
  );
  return out;
}

/**
 * The registry read again, now, for each address and its L2 alias twin (0.2.20, bug bounty 21 Nov): right before a
 * withdrawal is signed, never an answer from earlier in the tab. A wallet that registered after the page loaded (one that
 * published your meta-address, say) is then caught. Every address gets an answer: true, false or null (not read).
 */
export async function registryNow(client: PublicClient, addrs: readonly string[], twin: (a: string) => string): Promise<Record<string, boolean | null>> {
  const valid = addrs.filter((a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a));
  const need = [...new Set([...valid, ...valid.map((a) => twin(a))].map((a) => a.toLowerCase()))];
  const m = need.length ? await registeredMap(client, need).catch((): Record<string, boolean | null> => ({})) : {};
  for (const a of need) if (typeof m[a] !== 'boolean') m[a] = null;
  return m;
}

/** Recipient input: a meta-address, an address with a registered meta-address, or an ENS name that resolves to one. */
export async function resolveRecipient(
  input: string,
  client: PublicClient,
  mainnetRpc: string,
): Promise<{ meta: MetaAddress; via: string }> {
  const s = input.trim();
  // anything shaped like a meta-address (st: or 0x hex that is not a 20-byte address) goes to the strict parser, which
  // accepts only the 66-byte ERC-5564 format and says what is wrong with anything else (0.2.10)
  if (s.startsWith('st:') || (/^0x[0-9a-fA-F]*$/.test(s) && s.length !== 42)) return { meta: parseMetaAddress(s), via: 'meta-address' };
  let address: Address | null = null;
  if (isAddress(s)) address = s;
  else if (/\.[a-z]{2,}$/i.test(s)) {
    const ens = createPublicClient({ chain: mainnet, transport: http(mainnetRpc) });
    address = await ens.getEnsAddress({ name: normalize(s) });
    if (!address) throw new Error(`${s} does not resolve to an address`);
  } else throw new Error('Enter a stealth meta-address (st:eth:0x…), an address or an ENS name');
  const m = await registeredMeta(client, address);
  if (!m) throw new Error('This address has no stealth meta-address registered (ERC-6538). Ask them for their st:eth: address.');
  return { meta: parseMetaAddress(m), via: `registry (${address.slice(0, 6)}…${address.slice(-4)})` };
}

export type SendResult = {
  stealthAddress: Hex;
  ephemeralPublicKey: Hex;
  viewTag: number;
  announceTx: Hex;
  transferTx?: Hex;
  /** What was announced with the one-time address (view tag, asset, amount). */
  metadata?: Hex;
  /** Set once the announcement receipt checked out (announcementProblem): only from then on may the payment follow. */
  announced?: boolean;
  /** The account's next nonce, read right before the wallet is asked for the payment (0.2.20, see PendingPayment). */
  sendNonce?: number;
};

/**
 * An unfinished payment as the Send card keeps it, so Finish payment can complete it after a reload. It is saved only
 * after the announcement checked out, with what was announced; the payment hash is added as soon as the wallet returns
 * it. Records saved before this fix have no ephemeral key, metadata or caller; Finish does not pay those.
 */
export type PendingPayment = {
  stealthAddress: Hex;
  announceTx: Hex;
  amountWei: string;
  ephemeralPublicKey?: Hex;
  metadata?: Hex;
  caller?: Address;
  transferTx?: Hex;
  /**
   * Set right before the wallet is asked to send the payment (0.2.19, bug bounty #51): a page closed before the wallet
   * returned the hash leaves this without `transferTx`, and Finish payment then waits while the account has a pending
   * transaction instead of paying a second time.
   */
  sendingAt?: number;
  /**
   * The account's next nonce, read right before the wallet was asked (0.2.20, bug bounty 24 Nov). Until the account has
   * a mined transaction with this nonce, the payment may still be on its way, so Finish payment waits.
   */
  sendNonce?: number;
};

/**
 * What this device asked a wallet to pay to a one-time address (0.2.20, bug bounty 24 Nov), kept per chain and one-time
 * address in localStorage, so every tab and every reload sees it, whatever its own copy of the unfinished payment says.
 * Written right before the wallet is asked, with the account's next nonce; the hash is added when the wallet returns it.
 * Removed once the payment confirmed, or when the wallet refused to sign it.
 */
export type SentRecord = { at: number; account: string; nonce: number; tx?: Hex };
export type SentLedger = {
  get(chainId: number, stealthAddress: string): SentRecord | null;
  set(chainId: number, stealthAddress: string, r: SentRecord): void;
  remove(chainId: number, stealthAddress: string): void;
};
type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const memoryKV = (): KV => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};
/** A ledger over a key-value store; localStorage by default, and memory for this page when storage is unavailable. */
export function sentLedger(store?: KV | null): SentLedger {
  const mem = memoryKV();
  const kv = (): KV => {
    if (store) return store;
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch {
      /* storage blocked */
    }
    return mem;
  };
  const key = (chainId: number, a: string) => `eph:finish-sent:${chainId}:${a.toLowerCase()}`;
  const safe = <T>(f: () => T, d: T): T => {
    try {
      return f();
    } catch {
      return d;
    }
  };
  return {
    get(chainId, a) {
      return safe(() => {
        const raw = kv().getItem(key(chainId, a)) ?? mem.getItem(key(chainId, a));
        if (!raw) return null;
        const r = JSON.parse(raw) as SentRecord;
        const ok =
          typeof r.at === 'number' &&
          typeof r.account === 'string' &&
          /^0x[0-9a-fA-F]{40}$/.test(r.account) &&
          Number.isSafeInteger(r.nonce) &&
          r.nonce >= 0 &&
          (r.tx === undefined || (typeof r.tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(r.tx)));
        return ok ? r : null;
      }, null);
    },
    set(chainId, a, r) {
      const v = JSON.stringify(r);
      // memory too: a write the storage refuses still holds for this page
      mem.setItem(key(chainId, a), v);
      safe(() => kv().setItem(key(chainId, a), v), undefined);
    },
    remove(chainId, a) {
      mem.removeItem(key(chainId, a));
      safe(() => kv().removeItem(key(chainId, a)), undefined);
    },
  };
}
const defaultLedger = sentLedger();

/** True when the wallet said the user refused the request (EIP-1193 4001): then nothing was signed or sent. */
export function isUserRejection(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 8; x = (x as { cause?: unknown }).cause, i++) {
    const o = x as { code?: unknown; name?: unknown };
    if (o.code === 4001 || o.name === 'UserRejectedRequestError') return true;
  }
  return false;
}

const NOTHING_SENT = 'No ETH was sent.';

/** Why a payment does not follow an announcement. Each one says that nothing was paid. */
export const ANNOUNCE_PROBLEM = {
  cancelled: `The announcement was cancelled in your wallet, so the receiver could not find this payment. ${NOTHING_SENT} Start the payment again.`,
  replaced: `The announcement was replaced in your wallet (sped up or changed), so it is not the one this payment was made for. ${NOTHING_SENT} Start the payment again.`,
  missing: `The announcement is not on chain (it was dropped, replaced or cancelled). ${NOTHING_SENT} Start the payment again.`,
  reverted: `The announcement failed on chain. ${NOTHING_SENT} Start the payment again.`,
  noLog: `The announcement confirmed, but it does not announce this one-time address as it was sent, so the receiver could not find the payment. ${NOTHING_SENT} Start the payment again.`,
  timeout: `The announcement did not confirm in time. ${NOTHING_SENT} Check it in your wallet, then start the payment again.`,
  unread: `The announcement could not be read from the network. ${NOTHING_SENT} Try again in a moment.`,
  old: `This unfinished payment was saved by an older version of the app, so its announcement cannot be checked. ${NOTHING_SENT} Discard it and send again.`,
} as const;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Why no payment may follow this announcement, or null when it may. The receipt must be for the announcement
 * transaction itself (not a replacement or a cancel), it must have succeeded, and it must hold the ERC-5564 Announcer's
 * Announcement event with this one-time address (topic 2), the caller who sent it and the ephemeral key and metadata
 * that were sent. Only then can the receiver's scan find the payment; otherwise the ETH would land on an address nobody
 * looks at (with a replaced or cancelled announcement the ephemeral key exists only in the dropped transaction).
 */
export function announcementProblem(
  receipt: Pick<TransactionReceipt, 'transactionHash' | 'status' | 'logs'> | null,
  sent: Pick<PendingPayment, 'stealthAddress' | 'announceTx' | 'ephemeralPublicKey' | 'metadata' | 'caller'>,
  replaced?: string,
): string | null {
  if (replaced === 'cancelled') return ANNOUNCE_PROBLEM.cancelled;
  if (replaced) return ANNOUNCE_PROBLEM.replaced;
  if (!receipt) return ANNOUNCE_PROBLEM.missing;
  if (!same(receipt.transactionHash, sent.announceTx)) return ANNOUNCE_PROBLEM.replaced;
  if (receipt.status !== 'success') return ANNOUNCE_PROBLEM.reverted;
  const { ephemeralPublicKey, metadata, caller } = sent;
  if (!ephemeralPublicKey || !metadata || !caller) return ANNOUNCE_PROBLEM.old;
  const found = parseEventLogs({ abi: announcerAbi, eventName: 'Announcement', logs: receipt.logs }).some(
    (l) =>
      same(l.address, ANNOUNCER) &&
      l.args.schemeId === SCHEME_ID &&
      same(l.args.stealthAddress, sent.stealthAddress) &&
      same(l.args.caller, caller) &&
      same(l.args.ephemeralPubKey, ephemeralPublicKey) &&
      same(l.args.metadata, metadata),
  );
  return found ? null : ANNOUNCE_PROBLEM.noLog;
}

/** The step right before the wallet is asked for the payment (0.2.19): the Send card marks the record `sendingAt` there. */
export const PAY_STEP = 'Confirm 2 of 2 in your wallet: the payment';

/**
 * Pays a meta-address: announce first, then transfer. If the transfer never happens, the receiver only sees an empty
 * announcement; if it were the other way round, money could land somewhere the receiver cannot find. So the transfer
 * waits for the announcement's own receipt and goes out only when announcementProblem finds nothing wrong: a replaced,
 * cancelled, reverted, unconfirmed or unannounced announcement stops here with nothing paid. The steps from the check
 * on carry `announced`, the step after the wallet returns the payment carries `transferTx`.
 */
export async function sendETH(
  wallet: WalletClient,
  client: PublicClient,
  account: Address,
  meta: MetaAddress,
  amountWei: bigint,
  onStep: (s: string, partial?: Partial<SendResult>) => void,
  ledger: SentLedger = defaultLedger,
): Promise<SendResult> {
  const g = generateStealthAddress(meta);
  const metadata = metadataForETH(g.viewTag, amountWei);
  onStep('Confirm 1 of 2 in your wallet: the announcement', { ...g, metadata });
  const announceTx = await wallet.writeContract({
    account,
    chain: wallet.chain,
    address: ANNOUNCER,
    abi: announcerAbi,
    functionName: 'announce',
    args: [SCHEME_ID, g.stealthAddress, g.ephemeralPublicKey, metadata],
  });
  onStep('Waiting for the announcement to confirm', { ...g, metadata, announceTx });
  let replaced: string | undefined;
  let receipt: TransactionReceipt;
  try {
    receipt = await client.waitForTransactionReceipt({
      hash: announceTx,
      onReplaced: (r) => {
        replaced = r.reason;
      },
    });
  } catch (e) {
    throw new Error(e instanceof Error && e.name === 'WaitForTransactionReceiptTimeoutError' ? ANNOUNCE_PROBLEM.timeout : ANNOUNCE_PROBLEM.unread);
  }
  const problem = announcementProblem(
    receipt,
    { stealthAddress: g.stealthAddress, announceTx, ephemeralPublicKey: g.ephemeralPublicKey, metadata, caller: account },
    replaced,
  );
  if (problem) throw new Error(problem);
  const announced = { ...g, metadata, announceTx, announced: true };
  onStep(PAY_STEP, announced);
  const transferTx = await payStealth(
    wallet,
    client,
    account,
    g.stealthAddress,
    amountWei,
    (s, tx) => onStep(s, tx ? { ...announced, transferTx: tx } : announced),
    (nonce) => onStep(PAY_STEP, { ...announced, sendNonce: nonce }),
    ledger,
  );
  return { ...announced, transferTx };
}

/** Why a payment step that the wallet sent did not pay (0.2.15, bug bounty 8 Nov). */
export const PAY_PROBLEM = {
  cancelled: 'The payment was cancelled in your wallet, so nothing was paid. The announcement stays: Finish payment can pay it later.',
  reverted: 'The payment failed on chain, so nothing was paid. Finish payment can pay it later.',
  replaced:
    'Your wallet replaced the payment with a different transaction (another address or amount), so this one-time address was not paid as announced. Check your wallet before you try again.',
} as const;

/**
 * The payment step on its own. The wallet's hash goes to onStep before the wait, so the caller can keep it: a payment
 * that is sent but not confirmed yet (or whose wait fails) is never offered again by Finish payment. A payment the
 * wallet sped up is followed to its replacement, whose hash is kept instead; one the wallet cancelled, or one that
 * reverted, throws instead of reading as done (0.2.15, bug bounty 8 Nov).
 */
export async function payStealth(
  wallet: WalletClient,
  client: PublicClient,
  account: Address,
  stealthAddress: Hex,
  amountWei: bigint,
  onStep: (s: string, transferTx?: Hex) => void,
  beforeSend?: (nonce: number) => void | Promise<void>,
  ledger: SentLedger = defaultLedger,
  pending?: PendingPayment,
): Promise<Hex> {
  // the account's next nonce, before the wallet is asked (0.2.20, bug bounty 24 Nov): Finish payment waits until a
  // transaction with it is mined. Without it nothing is asked, so a payment is never left in an unknown state.
  const chainId = client.chain?.id ?? 0;
  let nonce: number | null = null;
  try {
    nonce = await client.getTransactionCount({ address: account, blockTag: 'pending' });
  } catch {
    nonce = null;
  }
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0)
    throw new Error('Could not read your account from the network, so the payment was not sent. Try again in a moment.');
  // last look before the wallet is asked to broadcast (0.2.20, Finish lock): the one-time address and the account are read
  // again. It runs before anything is recorded, so a refusal leaves no trace of a payment that was never asked for.
  await recheckBeforeBroadcast(client, account, stealthAddress, pending, ledger);
  ledger.set(chainId, stealthAddress, { at: Date.now(), account, nonce });
  await beforeSend?.(nonce);
  let transferTx: Hex;
  try {
    transferTx = await wallet.sendTransaction({ account, chain: wallet.chain, to: stealthAddress, value: amountWei });
  } catch (e) {
    // refused in the wallet: nothing was signed, so nothing can be on its way
    if (isUserRejection(e)) ledger.remove(chainId, stealthAddress);
    throw e;
  }
  ledger.set(chainId, stealthAddress, { at: Date.now(), account, nonce, tx: transferTx });
  onStep('Waiting for the payment to confirm', transferTx);
  let replaced: { reason: string; hash: Hex; to: string | null; value: bigint } | undefined;
  const receipt = await client.waitForTransactionReceipt({
    hash: transferTx,
    onReplaced: (r) => {
      replaced = { reason: r.reason, hash: r.transaction.hash, to: r.transaction.to ?? null, value: r.transaction.value };
    },
  });
  // mined (this payment, its replacement or a cancel that took its nonce): nothing more is on its way, and what follows
  // is read from the chain. A wait that failed leaves the record, so Finish keeps waiting (0.2.20).
  ledger.remove(chainId, stealthAddress);
  if (replaced?.reason === 'cancelled') throw new Error(PAY_PROBLEM.cancelled);
  // a replacement counts only when it pays the same one-time address the same amount (0.2.19, bug bounty #109): a
  // wallet can replace a payment with a transaction to somewhere else, which is not this payment
  if (replaced && (!replaced.to || replaced.to.toLowerCase() !== stealthAddress.toLowerCase() || replaced.value !== amountWei))
    throw new Error(PAY_PROBLEM.replaced);
  const done = replaced ? replaced.hash : transferTx;
  if (done !== transferTx) onStep('Waiting for the payment to confirm', done);
  if (receipt.status !== 'success') throw new Error(PAY_PROBLEM.reverted);
  return done;
}

export type FinishCheck =
  | { offer: true }
  | { offer: false; why: 'paid' | 'pending' | 'sending' | 'unseen' | 'funded' | 'announcement' | 'unread' | 'account'; message: string };

/** How long a record from 0.2.19 (asked, no hash, no nonce) waits before Finish may be offered again (0.2.20). */
export const FINISH_SETTLE_MS = 30 * 60_000;

/** Why Finish payment is not offered for an unfinished payment (shown on the card). */
export const FINISH_PROBLEM = {
  paid: 'This payment was already sent and confirmed. Finish payment is not offered, so it is not paid twice.',
  pending: 'This payment was sent and is waiting to confirm. Finish payment is not offered, so it is not paid twice.',
  sending:
    'Your wallet was asked to send this payment, and the network does not show yet whether it did. Finish payment is not offered until it does, so it is not paid twice. Check your wallet: if you rejected it or it was dropped, discard this and send again.',
  unseen:
    'Your wallet sent a payment for this one-time address that the network does not show yet. Finish payment is not offered, so it is not paid twice. Check your wallet: if the payment was dropped, discard this and send again.',
  funded: 'This one-time address already received ETH or sent a transaction, so it was paid. Finish payment is not offered.',
  unread: 'Could not check whether this payment was already sent. Finish payment is not offered until it can be checked. Try again in a moment.',
  otherTab: 'Finish payment is already running for this payment in another tab or window. Finish it there, or wait a few minutes and try again.',
  account:
    'This payment was started from another account. Finish payment is offered only to the account that announced it: connect that account, or discard this.',
} as const;

const notFound = (e: unknown) => e instanceof Error && (e.name === 'TransactionReceiptNotFoundError' || e.name === 'TransactionNotFoundError');
const orNull = (e: unknown) => {
  if (notFound(e)) return null;
  throw e;
};

/**
 * Whether Finish payment may be offered for an unfinished payment: only when nothing was sent. The recorded payment
 * (mined, pending, or kept by the wallet but not visible yet) and the one-time address (any balance, any transaction it
 * sent) are checked first, then the announcement receipt again with announcementProblem. A read that fails offers
 * nothing.
 */
export async function checkFinish(
  client: PublicClient,
  p0: PendingPayment,
  account?: Address | null,
  ledger: SentLedger = defaultLedger,
  now: () => number = Date.now,
): Promise<FinishCheck> {
  const no = (why: Exclude<FinishCheck, { offer: true }>['why'], message: string): FinishCheck => ({ offer: false, why, message });
  // the announcement was checked against its caller: only that account may pay it (0.2.15, bug bounty 8 Nov)
  // (a record without a caller is older than that check: the announcement check below refuses it)
  if (account !== undefined && (!account || (!!p0.caller && !same(p0.caller, account)))) return no('account', FINISH_PROBLEM.account);
  // what any tab of this device asked a wallet to pay here (0.2.20, bug bounty 24 Nov), on top of this copy of the record:
  // another tab, or this page before a reload, may have sent the payment while this copy still says nothing was sent
  const sent = ledger.get(client.chain?.id ?? 0, p0.stealthAddress);
  const p: PendingPayment = sent
    ? { ...p0, transferTx: p0.transferTx ?? sent.tx, sendingAt: p0.sendingAt ?? sent.at, sendNonce: p0.sendNonce ?? sent.nonce }
    : p0;
  const payer = (account ?? sent?.account ?? p.caller) as Address | undefined;
  try {
    // the wallet was asked to pay but the hash never reached the page (0.2.19, bug bounty #51). Since 0.2.20 (bug bounty
    // 24 Nov) Finish waits until the account has a mined transaction with the nonce read before the wallet was asked:
    // a payment the wallet broadcast that this RPC does not show yet leaves the pending count equal to the latest one,
    // which read as "nothing pending" and let Finish pay a second time. A record from 0.2.19, without that nonce, waits
    // FINISH_SETTLE_MS after it was asked instead.
    if (p.sendingAt && !p.transferTx) {
      if (!payer) return no('unread', FINISH_PROBLEM.unread);
      const [latest, pendingCount] = await Promise.all([
        client.getTransactionCount({ address: payer, blockTag: 'latest' }),
        client.getTransactionCount({ address: payer, blockTag: 'pending' }),
      ]);
      if (pendingCount > latest) return no('pending', FINISH_PROBLEM.pending);
      if (typeof p.sendNonce === 'number' ? latest <= p.sendNonce : now() - p.sendingAt < FINISH_SETTLE_MS)
        return no('sending', FINISH_PROBLEM.sending);
    }
    if (p.transferTx) {
      const paid = await client.getTransactionReceipt({ hash: p.transferTx }).catch(orNull);
      if (paid?.status === 'success') return no('paid', FINISH_PROBLEM.paid);
      if (!paid) {
        const tx = await client.getTransaction({ hash: p.transferTx }).catch(orNull);
        if (tx) return no('pending', FINISH_PROBLEM.pending);
        // gone from the network: a wallet that sped it up paid under another hash, so the one-time address decides
        // before "unseen" (bug bounty 8 Nov: a repriced payment read as unseen invited paying twice)
        const [balance, nonce] = await Promise.all([
          client.getBalance({ address: p.stealthAddress }),
          client.getTransactionCount({ address: p.stealthAddress }),
        ]);
        return balance > 0n || nonce > 0 ? no('funded', FINISH_PROBLEM.funded) : no('unseen', FINISH_PROBLEM.unseen);
      }
      // mined but reverted: that transaction moved nothing, the checks below decide
    }
    const [balance, nonce] = await Promise.all([
      client.getBalance({ address: p.stealthAddress }),
      client.getTransactionCount({ address: p.stealthAddress }),
    ]);
    if (balance > 0n || nonce > 0) return no('funded', FINISH_PROBLEM.funded);
    const receipt = await client.getTransactionReceipt({ hash: p.announceTx }).catch(orNull);
    const problem = announcementProblem(receipt, p);
    return problem ? no('announcement', problem) : { offer: true };
  } catch {
    return no('unread', FINISH_PROBLEM.unread);
  }
}

/** How long a finish lock with nothing in flight stays held. A crash that leaves the lock behind clears after this. */
const FINISH_LOCK_TTL_MS = 600_000;
/** How often an in-flight Finish rewrites its lock timestamp. Short next to the 10 minute lifetime. */
const FINISH_LOCK_HEARTBEAT_MS = 60_000;

/** Finish payment: checkFinish before taking the lock, keep that lock alive while the payment is in flight, then pay. */
export async function finishPayment(
  wallet: WalletClient,
  client: PublicClient,
  account: Address,
  p: PendingPayment,
  onStep: (s: string, transferTx?: Hex) => void,
  beforeSend?: (nonce: number) => void | Promise<void>,
  ledger: SentLedger = defaultLedger,
): Promise<Hex> {
  onStep('Checking that nothing was sent yet');
  const c = await checkFinish(client, p, account, ledger);
  if (!c.offer) throw new Error(c.message);
  // one Finish at a time for this one-time address, across tabs (0.2.19, bug bounty #42)
  const lock = finishLock(p.stealthAddress);
  if (!lock.take()) throw new Error(FINISH_PROBLEM.otherTab);
  // a wallet prompt can sit open longer than the lock's own lifetime: refresh the timestamp while this payment is in flight
  const beat = setInterval(() => {
    lock.renew();
  }, FINISH_LOCK_HEARTBEAT_MS);
  // a timer must never keep a Node process (tests, tools) alive; browsers return a number and ignore this
  (beat as unknown as { unref?: () => void }).unref?.();
  try {
    // once more with the lock held (0.2.20): another tab may have asked its wallet between the check above and the lock
    const again = await checkFinish(client, p, account, ledger);
    if (!again.offer) throw new Error(again.message);
    onStep('Confirm the payment in your wallet');
    return await payStealth(wallet, client, account, p.stealthAddress, BigInt(p.amountWei), onStep, beforeSend, ledger, p);
  } finally {
    clearInterval(beat);
    lock.release();
  }
}

/**
 * A lock in localStorage, per one-time address: Finish payment in two tabs would otherwise pay twice. The stored value
 * is `<timestamp>-<lock id>`. A lock older than 10 minutes counts as left behind, so a crash with nothing in flight
 * still expires. `renew` rewrites only the timestamp, and only while this tab still owns the lock. Without storage the
 * lock always succeeds.
 */
export function finishLock(stealthAddress: string, now: () => number = Date.now, store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = typeof localStorage === 'undefined' ? null : localStorage) {
  const key = `eph:finish-lock:${stealthAddress.toLowerCase()}`;
  const lockId = Math.random().toString(36).slice(2);
  const owns = (held: string | null) => {
    if (!held) return false;
    const dash = held.indexOf('-');
    return dash > 0 && held.slice(dash + 1) === lockId;
  };
  const stamp = () => `${now()}-${lockId}`;
  return {
    take(): boolean {
      if (!store) return true;
      try {
        const held = store.getItem(key);
        const at = held ? Number(held.split('-')[0]) : NaN;
        if (held && Number.isFinite(at) && now() - at < FINISH_LOCK_TTL_MS) return false;
        const id = stamp();
        store.setItem(key, id);
        return store.getItem(key) === id;
      } catch {
        return true;
      }
    },
    renew(): boolean {
      if (!store) return true;
      try {
        if (!owns(store.getItem(key))) return false;
        const id = stamp();
        store.setItem(key, id);
        return store.getItem(key) === id;
      } catch {
        return false;
      }
    },
    release(): void {
      try {
        if (store && owns(store.getItem(key))) store.removeItem(key);
      } catch {
        /* storage unavailable */
      }
    },
  };
}

/**
 * Last look before the payment is broadcast. Finish passes its record and checkFinish runs again (the one-time
 * address, and a transaction from this account that is still waiting). With no record those same facts are read
 * directly. A read that fails refuses, so nothing is sent when the check cannot be made.
 */
async function recheckBeforeBroadcast(
  client: PublicClient,
  account: Address,
  stealthAddress: Hex,
  pending?: PendingPayment,
  ledger: SentLedger = defaultLedger,
): Promise<void> {
  try {
    const [latest, pendingCount, balance, nonce] = await Promise.all([
      client.getTransactionCount({ address: account, blockTag: 'latest' }),
      client.getTransactionCount({ address: account, blockTag: 'pending' }),
      client.getBalance({ address: stealthAddress }),
      client.getTransactionCount({ address: stealthAddress }),
    ]);
    if (pendingCount > latest) throw new Error(FINISH_PROBLEM.pending);
    if (balance > 0n || nonce > 0) throw new Error(FINISH_PROBLEM.funded);
  } catch (e) {
    if (e instanceof Error && (e.message === FINISH_PROBLEM.pending || e.message === FINISH_PROBLEM.funded)) throw e;
    throw new Error(FINISH_PROBLEM.unread);
  }
  if (pending) {
    // Finish: the same checks as before the lock (announcement still valid, nothing sent from any tab of this device)
    const again = await checkFinish(client, pending, account, ledger);
    if (!again.offer) throw new Error(again.message);
  }
}

/** Transactions sent from an address. A stealth address with no balance and no sent transaction was never paid. */
export async function noncesOf(client: PublicClient, addresses: Hex[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  await Promise.all(
    addresses.map(async (a) => {
      out[a.toLowerCase()] = await client.getTransactionCount({ address: a }).catch(() => -1);
    }),
  );
  return out;
}

export async function balancesOf(client: PublicClient, addresses: Hex[]): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  const queue = [...addresses];
  const worker = async () => {
    while (queue.length) {
      const a = queue.shift()!;
      try {
        out[a.toLowerCase()] = await client.getBalance({ address: a });
      } catch {
        out[a.toLowerCase()] = -1n;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

/** A token's symbol, decimals and the holder's balance. `balance` is null when balanceOf could not be read: unknown, never zero (0.2.12). */
export async function tokenInfo(client: PublicClient, token: Address, holder: Address) {
  const [symbol, decimals, balance] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => 'token'),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
    client
      .readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] })
      .then((b) => (typeof b === 'bigint' && b >= 0n ? b : null))
      .catch(() => null),
  ]);
  return {
    symbol: String(symbol),
    decimals: Number(decimals),
    balance,
    formatted: balance === null ? '' : formatUnits(balance, Number(decimals)),
  };
}

export async function payerOf(client: PublicClient, txHash: Hex): Promise<Address | undefined> {
  try {
    return (await client.getTransaction({ hash: txHash })).from;
  } catch {
    return undefined;
  }
}

export type WithdrawQuote = {
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  balance: bigint;
  /** OP-stack networks (Base): the L1 data fee the sequencer charges on top of gas, with a margin (0.2.19, #110). */
  l1Fee?: bigint;
};

/** True for an OP-stack network (Base, OP Mainnet): its chain definition names the GasPriceOracle predeploy. */
const isOpStack = (client: PublicClient) => !!(client.chain as { contracts?: { gasPriceOracle?: unknown } } | undefined)?.contracts?.gasPriceOracle;
/**
 * Arbitrum One, Nova and Sepolia (0.2.20, bug bounty 24 Nov). Arbitrum charges the L1 data cost as extra gas, so there is
 * no separate L1 fee to reserve: the gas estimate holds it. That estimate depends on the transaction's size and on the
 * L1 price when it is included, so it is taken for the amount really sent, with a margin, and never replaced by 21,000.
 */
const ARBITRUM_IDS = new Set([42161, 42170, 421614]);
const isArbitrum = (client: PublicClient) => ARBITRUM_IDS.has(client.chain?.id ?? 0);

/** Sends the whole ETH balance minus the fee. Network-standard fees only (H4). */
export async function quoteWithdrawETH(client: PublicClient, from: Address, to: Address): Promise<WithdrawQuote> {
  const [balance, fees] = await Promise.all([client.getBalance({ address: from }), client.estimateFeesPerGas()]);
  const maxFeePerGas = fees.maxFeePerGas!;
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas!;
  let gas: bigint;
  if (isArbitrum(client)) {
    // a failed estimate stops the quote: 21,000 gas leaves no room for the L1 part, and the withdrawal would be refused
    const first = await client.estimateGas({ account: from, to, value: 1n });
    const margin = (g: bigint) => g + g / 4n;
    const value = balance - margin(first) * maxFeePerGas;
    const real = value > 0n ? await client.estimateGas({ account: from, to, value }).catch(() => first) : first;
    gas = margin(real > first ? real : first);
  } else gas = await client.estimateGas({ account: from, to, value: 1n }).catch(() => 21000n);
  // On an OP-stack network the L1 data fee is charged from the balance too (0.2.19, bug bounty #110): without it a
  // full-balance withdrawal is rejected for insufficient funds. Read from the GasPriceOracle, plus a quarter as margin
  // (the L1 fee moves between the quote and inclusion); the margin stays on the payment address.
  let l1Fee = 0n;
  if (isOpStack(client)) {
    const raw = await estimateL1Fee(client as never, { account: from, to, value: balance > 0n ? balance : 1n, gas, maxFeePerGas, maxPriorityFeePerGas, chain: client.chain } as never);
    l1Fee = raw + raw / 4n;
  }
  const value = balance - gas * maxFeePerGas - l1Fee;
  return { value, gas, maxFeePerGas, maxPriorityFeePerGas, balance, ...(l1Fee > 0n ? { l1Fee } : {}) };
}

/**
 * Sends the withdrawal, signed in this tab with the payment key, through the RPC endpoint of Settings (or the default)
 * only: never through the wallet's provider, which would see the payment address and the destination next to the
 * account it knows (0.2.10).
 */
export async function withdrawETH(net: Net, rpc: string | undefined, stealthPrivateKey: Hex, to: Address, q: WithdrawQuote): Promise<Hex> {
  if (q.value <= 0n) throw new Error('The balance does not cover the network fee');
  const account = privateKeyToAccount(stealthPrivateKey);
  const w = createWalletClient({ chain: net.chain, transport: http(rpc || net.rpc, { retryCount: 1 }), account });
  return w.sendTransaction({
    account,
    chain: net.chain,
    to,
    value: q.value,
    gas: q.gas,
    maxFeePerGas: q.maxFeePerGas,
    maxPriorityFeePerGas: q.maxPriorityFeePerGas,
  });
}

// ------------------------------------------------------------------ token payments (e.g. from StealthBuy)

export type TokenWithdrawQuote = {
  token: Address;
  amount: bigint; // whole token balance of the payment address
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  ethBalance: bigint; // ETH already on the payment address for gas
};

/** Sends the whole token balance; gas must already be on the payment address (H5: never fund it from a known wallet). */
export async function quoteWithdrawToken(client: PublicClient, from: Address, token: Address, to: Address): Promise<TokenWithdrawQuote> {
  const [ethBalance, amount, fees] = await Promise.all([
    client.getBalance({ address: from }),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [from] }) as Promise<bigint>,
    client.estimateFeesPerGas(),
  ]);
  const gas = await client
    .estimateContractGas({ account: from, address: token, abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
    .then((g) => (g * 12n) / 10n) // 20% headroom: token contracts with hooks or taxes vary
    .catch(() => 90_000n);
  return { token, amount, gas, maxFeePerGas: fees.maxFeePerGas!, maxPriorityFeePerGas: fees.maxPriorityFeePerGas!, ethBalance };
}

/** Like withdrawETH: signed in this tab, sent through the RPC endpoint of Settings only, never the wallet (0.2.10). */
export async function withdrawToken(net: Net, rpc: string | undefined, stealthPrivateKey: Hex, to: Address, q: TokenWithdrawQuote): Promise<Hex> {
  if (q.amount <= 0n) throw new Error('Nothing to withdraw');
  if (q.ethBalance < q.gas * q.maxFeePerGas) throw new Error('The ETH on this payment does not cover the network fee (H5)');
  const account = privateKeyToAccount(stealthPrivateKey);
  const w = createWalletClient({ chain: net.chain, transport: http(rpc || net.rpc, { retryCount: 1 }), account });
  return w.writeContract({
    account,
    chain: net.chain,
    address: q.token,
    abi: erc20Abi,
    functionName: 'transfer',
    args: [to, q.amount],
    gas: q.gas,
    maxFeePerGas: q.maxFeePerGas,
    maxPriorityFeePerGas: q.maxPriorityFeePerGas,
  });
}

/** Why a token withdrawal stopped before the ETH left over from gas was sent on (0.2.11). */
export const TOKEN_PROBLEM = {
  reverted:
    'The token withdrawal failed on chain, so the token is still on this payment address. The ETH for gas stays there too, so you can try again.',
  unmoved:
    'The token withdrawal confirmed, but the token balance of this payment address did not go down: the token refused the transfer. The token and the ETH for gas stay there.',
  unread:
    'The token withdrawal confirmed, but the token balance of this payment address could not be read again, so it is not known whether the token left. The ETH for gas stays there. Check the address on the explorer before you try again.',
  restReverted:
    'The token left this payment address, but sending the ETH left over from gas failed on chain, so that ETH is still there. Withdraw it from this payment again.',
} as const;

/** Why an ETH withdrawal is not shown as sent (0.2.19, bug bounty #33): it reverted on chain, or it did not confirm. */
export const ETH_WITHDRAW_PROBLEM = {
  reverted: 'The withdrawal failed on chain, so the ETH is still on this payment address (only the network fee was spent). You can try again.',
  unconfirmed:
    'The withdrawal was sent but has not confirmed. It may still go through, or it was dropped. Check it on the explorer before you try again.',
} as const;

/** A token withdrawal that stopped. `moved`: the token may have reached the destination (then H3 must count it). */
export class TokenWithdrawStop extends Error {
  readonly moved: boolean;
  constructor(message: string, moved: boolean) {
    super(message);
    this.moved = moved;
  }
}

/** The chain steps of a token withdrawal, injectable so tests need no node (0.2.11). */
export type TokenWithdrawSteps = {
  sendToken: () => Promise<Hex>;
  waitFor: (hash: Hex) => Promise<{ status: 'success' | 'reverted' }>;
  /** The token balance of the payment address, read again after the transfer. */
  tokenBalance: () => Promise<bigint>;
  /** True when the address still holds another token (null or a throw = could not be read): its gas stays then. Read fresh, see otherTokensLeft. */
  otherTokens: () => Promise<boolean | null>;
  quoteRest: () => Promise<WithdrawQuote>;
  sendRest: (q: WithdrawQuote) => Promise<Hex>;
  onStep: (s: string, txs: Hex[]) => void;
  /** Called as soon as the token is confirmed gone from the address. */
  onMoved?: () => void;
};

/**
 * Sends the token, and only once it has left sends the ETH that is left over from gas to the same place (0.2.11).
 * The token has left when its transfer succeeded on chain and the token balance of the address went down from
 * `before`: a token whose transfer() returns false confirms without moving anything. While the address still holds
 * another token, or part of this one (0.2.12), or that cannot be read, the ETH stays, so that token keeps its gas. Before, the ETH went on after any
 * confirmed token transaction, and a failed transfer or a second token was left without gas.
 */
export async function withdrawTokenThenRest(
  d: TokenWithdrawSteps,
  before: bigint,
): Promise<{ txs: Hex[]; rest: 'sent' | 'kept' | 'dust' }> {
  const h1 = await d.sendToken();
  d.onStep('Waiting for confirmation', [h1]);
  const r1 = await d.waitFor(h1);
  if (r1.status !== 'success') throw new TokenWithdrawStop(TOKEN_PROBLEM.reverted, false);
  const after = await d.tokenBalance().catch(() => null);
  if (after === null) throw new TokenWithdrawStop(TOKEN_PROBLEM.unread, true);
  if (after >= before) throw new TokenWithdrawStop(TOKEN_PROBLEM.unmoved, false);
  d.onMoved?.();
  // part of the same token is still on the address (a fee on transfer, a balance that grew): its next transfer needs
  // the ETH, so it stays (0.2.12)
  if (after > 0n) return { txs: [h1], rest: 'kept' };
  const more = await d.otherTokens().catch(() => null);
  if (more !== false) return { txs: [h1], rest: 'kept' };
  const rest = await d.quoteRest();
  if (rest.value <= rest.gas * rest.maxFeePerGas) return { txs: [h1], rest: 'dust' };
  d.onStep('Sending the ETH left over from gas', [h1]);
  const h2 = await d.sendRest(rest);
  d.onStep('Waiting for confirmation', [h1, h2]);
  // the sweep's own receipt decides too (0.2.19, bug bounty #116): a reverted sweep is not "sent"
  const r2 = await d.waitFor(h2);
  if (r2.status !== 'success') throw new TokenWithdrawStop(TOKEN_PROBLEM.restReverted, true);
  return { txs: [h1, h2], rest: 'sent' };
}

/**
 * True when the address holds a token other than `token`, null when that cannot be told (0.2.12). The candidates are
 * listed fresh right before the ETH would go (a token that arrived after the scan is on that list), each balance is
 * read again, and an unreadable list or balance is not "no token": the ETH stays. A balance above zero wins over an
 * unreadable one.
 */
export async function otherTokensLeft(
  candidates: () => Promise<Address[] | null>,
  token: Address,
  balanceOf: (t: Address) => Promise<bigint>,
): Promise<boolean | null> {
  const list = await candidates().catch(() => null);
  if (!list) return null;
  const others = [...new Set(list.map((t) => t.toLowerCase() as Address))].filter((t) => t !== token.toLowerCase());
  const reads = await Promise.allSettled(others.map((t) => balanceOf(t)));
  if (reads.some((r) => r.status === 'fulfilled' && r.value > 0n)) return true;
  return reads.some((r) => r.status === 'rejected') ? null : false;
}
