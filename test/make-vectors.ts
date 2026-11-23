// Generates ERC-5564 scheme-1 test vectors from fixed labels and checks each one against the ScopeLift SDK.
import { writeFileSync } from 'node:fs';
import { keccak256, toBytes, bytesToHex, hexToBytes, type Hex } from 'viem';
import { privateKeyToAddress, privateKeyToAccount } from 'viem/accounts';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  generateStealthAddress as sdkGenerate,
  computeStealthKey as sdkComputeKey,
  checkStealthAddress as sdkCheck,
  generateKeysFromSignature as sdkKeys,
} from '@scopelift/stealth-address-sdk';
import { generateStealthAddress, keysFromSignature, metaAddressOf, parseMetaAddress, stealthPrivateKey } from '../src/lib/stealth';

const N = secp256k1.CURVE.n;
const scalar = (s: string) => `0x${(BigInt(keccak256(toBytes(s))) % N).toString(16).padStart(64, '0')}` as Hex;
const pub = (k: Hex) => bytesToHex(secp256k1.getPublicKey(hexToBytes(k), true));

const vectors = [];
for (let i = 0; i < 16; i++) {
  const spendingPrivateKey = scalar(`erc5564 scheme 1 vector ${i}: spending key`);
  const viewingPrivateKey = scalar(`erc5564 scheme 1 vector ${i}: viewing key`);
  const ephemeralPrivateKey = scalar(`erc5564 scheme 1 vector ${i}: ephemeral key`);
  const meta = metaAddressOf({ spendingPublicKey: pub(spendingPrivateKey), viewingPublicKey: pub(viewingPrivateKey) });
  const g = generateStealthAddress(parseMetaAddress(meta), ephemeralPrivateKey);
  const shared = bytesToHex(secp256k1.getSharedSecret(hexToBytes(ephemeralPrivateKey), hexToBytes(pub(viewingPrivateKey)), true));
  const hashedSharedSecret = keccak256(shared);
  const sk = stealthPrivateKey(spendingPrivateKey, viewingPrivateKey, g.ephemeralPublicKey);
  if (privateKeyToAddress(sk) !== g.stealthAddress) throw new Error(`vector ${i}: key does not control the address`);
  // the SDK must agree on every field
  const s = sdkGenerate({ stealthMetaAddressURI: `st:eth:${meta}`, ephemeralPrivateKey: hexToBytes(ephemeralPrivateKey) });
  if (s.stealthAddress !== g.stealthAddress || s.ephemeralPublicKey !== g.ephemeralPublicKey || s.viewTag !== `0x${g.viewTag.toString(16).padStart(2, '0')}`)
    throw new Error(`vector ${i}: SDK disagrees on generation`);
  const sdkSk = sdkComputeKey({ ephemeralPublicKey: g.ephemeralPublicKey, schemeId: 1, spendingPrivateKey, viewingPrivateKey });
  if (BigInt(sdkSk) !== BigInt(sk)) throw new Error(`vector ${i}: SDK disagrees on the stealth key`);
  const ok = sdkCheck({ ephemeralPublicKey: g.ephemeralPublicKey, schemeId: 1, spendingPublicKey: pub(spendingPrivateKey), userStealthAddress: g.stealthAddress, viewingPrivateKey, viewTag: s.viewTag });
  if (!ok) throw new Error(`vector ${i}: SDK check failed`);
  vectors.push({
    spendingPrivateKey,
    viewingPrivateKey,
    stealthMetaAddress: `st:eth:${meta}`,
    ephemeralPrivateKey,
    ephemeralPublicKey: g.ephemeralPublicKey,
    sharedSecret: shared,
    hashedSharedSecret,
    viewTag: `0x${g.viewTag.toString(16).padStart(2, '0')}`,
    stealthAddress: g.stealthAddress,
    stealthPrivateKey: sk,
  });
}

// key derivation from a signature (EIP-191 personal_sign by a fixed test key)
const signer = privateKeyToAccount(scalar('erc5564 key derivation vector: wallet key'));
const message = 'ERC-5564 key derivation test vector';
const signature = await signer.signMessage({ message });
const k = keysFromSignature(signature);
const sk2 = sdkKeys(signature);
if (k.spendingPrivateKey !== sk2.spendingPrivateKey || k.viewingPrivateKey !== sk2.viewingPrivateKey) throw new Error('SDK disagrees on key derivation');

const out = {
  description:
    'ERC-5564 scheme 1 (secp256k1 with view tags) test vectors. Keys come from keccak256 of the labels shown, mod n. Shared secret is the compressed point p_e * P_view (33 bytes); hashedSharedSecret = keccak256(sharedSecret); viewTag = first byte of hashedSharedSecret; stealth public key = P_spend + hashedSharedSecret * G; stealthPrivateKey = p_spend + hashedSharedSecret mod n. Every vector was checked against @scopelift/stealth-address-sdk 1.0.0-beta.5.',
  labels: 'erc5564 scheme 1 vector {i}: spending key | viewing key | ephemeral key',
  schemeId: 1,
  vectors,
  keyDerivation: {
    description: 'Keys from one EIP-191 signature: spendingPrivateKey = keccak256(r), viewingPrivateKey = keccak256(s) (mod n). Same as generateKeysFromSignature in the ScopeLift SDK.',
    signerAddress: signer.address,
    message,
    signature,
    spendingPrivateKey: k.spendingPrivateKey,
    viewingPrivateKey: k.viewingPrivateKey,
    stealthMetaAddress: `st:eth:${metaAddressOf(k)}`,
  },
};
writeFileSync(process.argv[2] ?? 'erc5564-scheme1-vectors.json', JSON.stringify(out, null, 2) + '\n');
console.log(`wrote ${vectors.length} vectors + key derivation; all match the SDK`);
