// Bug bounty 29.10 and 30.10 (client 0.2.11-beta): key derivation and the wallet behind it.
// 1. An ECDSA signature stays valid when s is replaced by n - s (and v flipped). keysFromSignature hashed s as signed,
//    so the same wallet gave two different viewing keys depending on which form it returned, and a payment to one
//    meta-address was invisible under the other. s = 0 and s >= n were accepted too, and the signer was never checked.
//    Since 0.2.11 the viewing key comes from the low form of s; a wallet that returned the high form before keeps its
//    payments, because the scan also reads with the keys that form gave (legacy).
// 2. A key signature that completed after the user switched accounts in the wallet bound the keys of one account to
//    the other, so H1 compared destinations with the wrong wallet. deriveKeys now checks the signer and the account
//    that is connected once signing is done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Hex, PublicClient, WalletClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';
import { secp256k1 } from '@noble/curves/secp256k1';
import { generateKeysFromSignature as sdkKeys } from '@scopelift/stealth-address-sdk';
import type { Net } from '../src/lib/chains';
import * as io from '../src/lib/io';
import { scan } from '../src/lib/scan';
import * as stealth from '../src/lib/stealth';
import { KEY_MESSAGE_V1, generateStealthAddress, keysFromSignature, metaAddressOf, metadataForETH, parseMetaAddress } from '../src/lib/stealth';

const N = secp256k1.CURVE.n;
const word = (v: bigint) => v.toString(16).padStart(64, '0');

/** The other valid form of a signature: s -> n - s, and the recovery byte flipped, so it still recovers the signer. */
function malleate(sig: Hex): Hex {
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130, 132), 16);
  const flipped = v === 27 ? 28 : v === 28 ? 27 : v === 0 ? 1 : 0;
  return `0x${sig.slice(2, 66)}${word(N - s)}${flipped.toString(16).padStart(2, '0')}` as Hex;
}

/** A wallet stand-in: signs with `signer`, in the form `form` picks for each call (low = as viem signs, high = malleated). */
function wallet(signer: ReturnType<typeof privateKeyToAccount>, form: (i: number) => 'low' | 'high', onSign?: (i: number) => void) {
  let i = 0;
  return {
    signMessage: async ({ message }: { account: Address; message: string }) => {
      const n = i++;
      const sig = await signer.signMessage({ message });
      onSign?.(n);
      return form(n) === 'high' ? malleate(sig) : sig;
    },
  } as unknown as WalletClient;
}

test('F06: the high-S form of a signature gives the same keys as the low-S form', async () => {
  for (let i = 0; i < 10; i++) {
    const acct = privateKeyToAccount(generatePrivateKey());
    const low = await acct.signMessage({ message: KEY_MESSAGE_V1 });
    const high = malleate(low);
    assert.notEqual(low, high);
    const a = keysFromSignature(low);
    const b = keysFromSignature(high);
    assert.equal(b.viewingPrivateKey, a.viewingPrivateKey, 'one wallet, one viewing key');
    assert.equal(b.spendingPrivateKey, a.spendingPrivateKey);
    assert.equal(metaAddressOf(b), metaAddressOf(a), 'one wallet, one meta-address');
    // low-S (what wallets return) is unchanged and still equals the ScopeLift SDK
    assert.equal(a.viewingPrivateKey, sdkKeys(low).viewingPrivateKey);
  }
});

test('F06 and #60 (0.2.19): the keys the high-S form gave before stay available as legacy keys, from either form', async () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  const low = await acct.signMessage({ message: KEY_MESSAGE_V1 });
  const high = malleate(low);
  const legacy = stealth.legacyKeysFromSignature?.(high);
  assert.ok(legacy, 'legacy keys for a high-S signature');
  // exactly what 0.2.10 (and the SDK, which hashes s as signed) derived from that signature
  assert.equal(legacy.viewingPrivateKey, sdkKeys(high).viewingPrivateKey);
  assert.equal(legacy.spendingPrivateKey, sdkKeys(high).spendingPrivateKey);
  assert.notEqual(legacy.viewingPrivateKey, keysFromSignature(high).viewingPrivateKey);
  // 0.2.19 (bug bounty #60): a wallet that now returns the low form still gets the keys its old high-S signature gave
  assert.equal(stealth.legacyKeysFromSignature(low)!.viewingPrivateKey, sdkKeys(high).viewingPrivateKey);
  assert.equal(stealth.isHighS(high), true);
  assert.equal(stealth.isHighS(low), false);
});

test('F06: s = 0, s >= n, r = 0 and r >= n are not signatures and give no keys', async () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  const sig = await acct.signMessage({ message: KEY_MESSAGE_V1 });
  const r = sig.slice(2, 66);
  const s = sig.slice(66, 130);
  const v = sig.slice(130);
  const bad: [string, Hex][] = [
    ['s = 0', `0x${r}${word(0n)}${v}` as Hex],
    ['s = n', `0x${r}${word(N)}${v}` as Hex],
    ['s = n + 1', `0x${r}${word(N + 1n)}${v}` as Hex],
    ['r = 0', `0x${word(0n)}${s}${v}` as Hex],
    ['r = n', `0x${word(N)}${s}${v}` as Hex],
  ];
  for (const [name, x] of bad) assert.throws(() => keysFromSignature(x), /Not a valid signature/, name);
});

// ------------------------------------------------------------------ the scan finds payments to the legacy meta-address

function rpcNet(): Net {
  return { key: 'local', label: 'test', chain: { id: 31337 } as Net['chain'], rpc: 'http://rpc.invalid', blockscout: null, explorer: '', announcerStartBlock: 0n, dev: true };
}

function chainWith(payments: { stealthAddress: Hex; ephemeralPublicKey: Hex; viewTag: number }[]) {
  return {
    getBlockNumber: async () => 1_000n,
    getLogs: async () =>
      payments.map((g, i) => ({
        args: {
          schemeId: 1n,
          stealthAddress: g.stealthAddress,
          caller: '0x0000000000000000000000000000000000000001',
          ephemeralPubKey: g.ephemeralPublicKey,
          metadata: metadataForETH(g.viewTag, 10n ** 16n),
        },
        transactionHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
        blockNumber: 500n + BigInt(i),
      })),
  } as unknown as PublicClient;
}

test('F06: a payment made to the meta-address of the old high-S keys is still found, and its key is the legacy one', async () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  const high = malleate(await acct.signMessage({ message: KEY_MESSAGE_V1 }));
  const legacy = stealth.legacyKeysFromSignature?.(high) ?? sdkKeys(high);
  const now = keysFromSignature(high);
  // one payer still has the old meta-address (0.2.10 showed it), one has the new one
  const oldPay = generateStealthAddress(parseMetaAddress(metaAddressOf(legacy as stealth.StealthKeys)));
  const newPay = generateStealthAddress(parseMetaAddress(metaAddressOf(now)));
  const found = await scan(rpcNet(), chainWith([oldPay, newPay]), { ...now, legacy: legacy as stealth.StealthKeys }, null, 'rpc', () => {});
  const got = found.map((f) => f.stealthAddress.toLowerCase()).sort();
  assert.deepEqual(got, [oldPay.stealthAddress.toLowerCase(), newPay.stealthAddress.toLowerCase()].sort());
  // the key that spends each one controls exactly that address
  const pk = stealth.paymentKeyFor([now, legacy as stealth.StealthKeys], oldPay.stealthAddress, oldPay.ephemeralPublicKey);
  assert.equal(privateKeyToAddress(pk).toLowerCase(), oldPay.stealthAddress.toLowerCase());
  const pk2 = stealth.paymentKeyFor([now, legacy as stealth.StealthKeys], newPay.stealthAddress, newPay.ephemeralPublicKey);
  assert.equal(privateKeyToAddress(pk2).toLowerCase(), newPay.stealthAddress.toLowerCase());
  // and none of a stranger's keys is ever used for it
  const stranger = keysFromSignature(await privateKeyToAccount(generatePrivateKey()).signMessage({ message: KEY_MESSAGE_V1 }));
  assert.throws(() => stealth.paymentKeyFor([stranger], oldPay.stealthAddress, oldPay.ephemeralPublicKey), /None of your keys/);
});

// ------------------------------------------------------------------ deriveKeys: the signer and the account

test('F06: a wallet that returns the high-S form gets the same keys as one that returns the low form, plus legacy keys', async () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  const lowKeys = await io.deriveKeys(wallet(acct, () => 'low'), acct.address);
  const highKeys = await io.deriveKeys(wallet(acct, () => 'high'), acct.address);
  assert.equal(highKeys.viewingPrivateKey, lowKeys.viewingPrivateKey);
  assert.equal(metaAddressOf(highKeys), metaAddressOf(lowKeys));
  // 0.2.19 (#60): the low form carries the high form's old keys too
  assert.equal((lowKeys as io.WalletKeys).legacy!.viewingPrivateKey, (highKeys as io.WalletKeys).legacy!.viewingPrivateKey);
  assert.ok((highKeys as io.WalletKeys).legacy, 'the older keys are kept for the scan');
  assert.equal((highKeys as io.WalletKeys).owner, acct.address);
  // one signature in each form: the same keys, so the wallet can recreate them
  const mixed = await io.deriveKeys(wallet(acct, (i) => (i === 0 ? 'low' : 'high')), acct.address);
  assert.equal(mixed.viewingPrivateKey, lowKeys.viewingPrivateKey);
});

test('F06: a signature that does not come from the connected account gives no keys', async () => {
  const a = privateKeyToAccount(generatePrivateKey());
  const b = privateKeyToAccount(generatePrivateKey());
  // the wallet signs with account A while the app asked for (and shows) account B
  await assert.rejects(io.deriveKeys(wallet(a, () => 'low'), b.address), /did not come from the connected account/);
});

test('F30: the account switched while the wallet was signing: the keys are dropped, not bound to the new account', async () => {
  const a = privateKeyToAccount(generatePrivateKey());
  const b = privateKeyToAccount(generatePrivateKey());
  let connected: Address = a.address;
  // the user switches to B in the wallet while the second signature prompt is open
  const w = wallet(a, () => 'low', (i) => {
    if (i === 1) connected = b.address;
  });
  await assert.rejects(io.deriveKeys(w, a.address, () => connected), /account changed while you were signing/);
  // no switch: the keys belong to A, and say so
  connected = a.address;
  const k = (await io.deriveKeys(wallet(a, () => 'low'), a.address, () => connected)) as io.WalletKeys;
  assert.equal(k.owner, a.address);
});

test('F30: the app checks the account that is connected after signing and uses the key owner for H1', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /deriveKeys\(walletClient, account, props\.currentAccount\)/);
  assert.match(app, /accountNow\.current = list\?\.\[0\] \?\? null;/);
  assert.match(app, /walletAddress: keys\.owner,/);
  // every payment key comes from the key set that controls the address
  assert.doesNotMatch(app, /stealthPrivateKey\(/);
});
