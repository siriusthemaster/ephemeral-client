// D11 end to end on anvil (run after test/e2e-setup.mjs): the guide file pays a meta-address with real ETH,
// finds the payment by scanning the Announcer, and spends from the one-time address with the recovered key.
// Usage: npx tsx test/viem-guide-e2e.ts   (anvil on 127.0.0.1:8545)
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, http, parseEther } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { newKeys, pay, scan } from '../examples/stealth-viem';
import { checkAnnouncement, parseMetaAddress, parseMetadata } from '../src/lib/stealth';

const transport = http('http://127.0.0.1:8545');
const client = createPublicClient({ chain: foundry, transport });
// anvil's first default account (public test key, holds only local test ETH)
const SENDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const wallet = createWalletClient({ account: privateKeyToAccount(SENDER), chain: foundry, transport });

const from = await client.getBlockNumber();
const keys = newKeys();
const other = newKeys();
await pay(wallet, other.meta, parseEther('0.002')); // a stranger's payment in the same range
const { to, hash } = await pay(wallet, keys.meta, parseEther('0.001'));
await client.waitForTransactionReceipt({ hash });
assert.equal(await client.getBalance({ address: to }), parseEther('0.001'));
console.log('PASS paid 0.001 ETH to a fresh address', to);

const found = await scan(client, keys, from);
assert.equal(found.length, 1);
assert.equal(found[0].address, to);
console.log('PASS scan finds exactly our payment, not the stranger one');

// our client reads the same on-chain announcement
const logs = await client.getLogs({ address: '0x55649E01B5Df198D18D95b5cc5051630cfD45564', fromBlock: from });
assert.equal(logs.length, 2);
const meta = parseMetaAddress(keys.meta);
const { decodeEventLog } = await import('viem');
const { announcerAbi } = await import('../src/lib/abi');
const hits = logs
  .map((l) => decodeEventLog({ abi: announcerAbi, data: l.data, topics: l.topics }).args as any)
  .filter((a) => checkAnnouncement({ viewingPrivateKey: keys.view, spendingPublicKey: meta.spendingPublicKey }, { ephemeralPublicKey: a.ephemeralPubKey, viewTag: parseMetadata(a.metadata).viewTag, stealthAddress: a.stealthAddress }));
assert.equal(hits.length, 1);
assert.equal(parseMetadata(hits[0].metadata).amount, parseEther('0.001'));
console.log('PASS our client finds the same payment and reads the amount');

const dest = privateKeyToAccount(generatePrivateKey()).address;
const spender = createWalletClient({ account: privateKeyToAccount(found[0].privateKey), chain: foundry, transport });
const h2 = await spender.sendTransaction({ to: dest, value: parseEther('0.0005') });
assert.equal((await client.waitForTransactionReceipt({ hash: h2 })).status, 'success');
assert.equal(await client.getBalance({ address: dest }), parseEther('0.0005'));
console.log('PASS recovered key spends from the one-time address');
console.log('VIEM GUIDE E2E PASS');
