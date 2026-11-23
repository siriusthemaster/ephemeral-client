// Stand-ins for the wallet and the chain behind the Send flow (send-announce-receipt and send-finish-once tests).
// Nothing here talks to a network: every read answers from the objects the test gives it.
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  encodeAbiParameters,
  encodeEventTopics,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { mainnet } from 'viem/chains';
import { ANNOUNCER, announcerAbi } from '../src/lib/abi';
import { keysFromSignature, metaAddressOf, parseMetaAddress } from '../src/lib/stealth';

export const PAYER = '0x00000000000000000000000000000000000a11ce' as Address;
export const ANN = `0x${'a1'.repeat(32)}` as Hex; // the announcement the wallet returned
export const PAY = `0x${'b2'.repeat(32)}` as Hex; // the payment the wallet returned
export const OTHER = `0x${'c3'.repeat(32)}` as Hex; // a replacement or cancel transaction
export const ELSEWHERE = '0x000000000000000000000000000000000000beef' as Hex;
export const META = parseMetaAddress(metaAddressOf(keysFromSignature(`0x${'11'.repeat(32)}${'22'.repeat(32)}1b`)));

export type Sent = { stealthAddress: Hex; ephemeralPublicKey: Hex; metadata: Hex };

/** An Announcement log as the ERC-5564 Announcer emits it; `o` changes one field to build a wrong one. */
export function announcementLog(
  s: Sent,
  o: { emitter?: Hex; caller?: Hex; stealthAddress?: Hex; ephemeralPublicKey?: Hex; metadata?: Hex; tx?: Hex } = {},
) {
  return {
    address: o.emitter ?? ANNOUNCER,
    topics: encodeEventTopics({
      abi: announcerAbi,
      eventName: 'Announcement',
      args: { schemeId: 1n, stealthAddress: o.stealthAddress ?? s.stealthAddress, caller: o.caller ?? PAYER },
    }),
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [o.ephemeralPublicKey ?? s.ephemeralPublicKey, o.metadata ?? s.metadata]),
    blockNumber: 100n,
    blockHash: `0x${'00'.repeat(32)}` as Hex,
    transactionHash: o.tx ?? ANN,
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  };
}

/** Some other log (an ERC-20 Transfer from a token contract), to show a receipt without the Announcement. */
export const otherLog = {
  address: '0x000000000000000000000000000000000000dead' as Hex,
  topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${'0'.repeat(64)}`, `0x${'0'.repeat(64)}`] as Hex[],
  data: `0x${'0'.repeat(64)}` as Hex,
  blockNumber: 100n,
  blockHash: `0x${'00'.repeat(32)}` as Hex,
  transactionHash: ANN,
  transactionIndex: 0,
  logIndex: 1,
  removed: false,
};

export function receipt(hash: Hex, status: 'success' | 'reverted', logs: unknown[]) {
  return { transactionHash: hash, status, logs, blockNumber: 100n, from: PAYER, to: ANNOUNCER };
}

/** A wallet that records what it is asked to sign: the announcement, then any payment. */
export function mockWallet() {
  const calls = { announce: [] as unknown[][], pay: [] as { to: Hex; value: bigint }[] };
  const wallet = {
    chain: mainnet,
    writeContract: async (a: { args: unknown[] }) => {
      calls.announce.push(a.args);
      return ANN;
    },
    sendTransaction: async (t: { to: Hex; value: bigint }) => {
      calls.pay.push({ to: t.to, value: t.value });
      return PAY;
    },
  } as unknown as WalletClient;
  return { wallet, calls };
}

/** What the wallet was asked to announce: [schemeId, stealthAddress, ephemeralPubKey, metadata]. */
export function sentOf(calls: { announce: unknown[][] }): Sent {
  const [, stealthAddress, ephemeralPublicKey, metadata] = calls.announce[0] as [bigint, Hex, Hex, Hex];
  return { stealthAddress, ephemeralPublicKey, metadata };
}

type Wait = { hash: Hex; onReplaced?: (r: { reason: string; replacedTransaction: unknown; transaction: unknown; transactionReceipt: unknown }) => void };

/**
 * The chain behind one Send: `announce` decides what waiting for the announcement gives (a receipt, a replacement, a
 * timeout), from what the wallet was asked to announce. The payment always confirms. Reads by hash, balance and
 * nonce answer from `o`; a hash it does not know is not found, like a node.
 */
export function mockChain(
  calls: { announce: unknown[][] },
  o: {
    announce?: (sent: Sent, p: Wait) => Promise<unknown>;
    receipts?: Record<string, unknown>;
    txs?: Record<string, unknown>;
    balance?: bigint | Error;
    nonce?: number | Error;
    payWait?: Promise<void>;
  } = {},
) {
  const seen = { waits: [] as Wait[], reads: [] as string[] };
  const client = {
    waitForTransactionReceipt: async (p: Wait) => {
      seen.waits.push(p);
      if (p.hash === PAY) {
        await o.payWait;
        return receipt(PAY, 'success', []);
      }
      if (!o.announce) throw new Error('no announcement in this test');
      return o.announce(sentOf(calls), p);
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      seen.reads.push(`receipt ${hash}`);
      const r = o.receipts?.[hash];
      if (r instanceof Error) throw r;
      if (!r) throw new TransactionReceiptNotFoundError({ hash });
      return r;
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      seen.reads.push(`tx ${hash}`);
      const t = o.txs?.[hash];
      if (t instanceof Error) throw t;
      if (!t) throw new TransactionNotFoundError({ hash });
      return t;
    },
    getBalance: async () => {
      seen.reads.push('balance');
      if (o.balance instanceof Error) throw o.balance;
      return o.balance ?? 0n;
    },
    getTransactionCount: async () => {
      seen.reads.push('nonce');
      if (o.nonce instanceof Error) throw o.nonce;
      return o.nonce ?? 0;
    },
  } as unknown as PublicClient;
  return { client, seen };
}
