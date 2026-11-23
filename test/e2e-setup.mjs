// Puts the canonical ERC-5564 Announcer and ERC-6538 Registry on a local anvil chain.
// The chain id is read from anvil, so the same setup serves an L2 stand-in (D13: anvil --chain-id 8453).
import { createPublicClient, createTestClient, createWalletClient, http } from 'viem';
import { foundry as anvilChain } from 'viem/chains';
import { ERC5564_BYTECODE, ERC6538_BYTECODE } from '@scopelift/stealth-address-sdk';
const transport = http('http://127.0.0.1:8545');
const foundry = { ...anvilChain, id: Number(await createPublicClient({ transport }).request({ method: 'eth_chainId' })) };
const pub = createPublicClient({ chain: foundry, transport });
const test = createTestClient({ chain: foundry, mode: 'anvil', transport });
const [acct] = await createWalletClient({ chain: foundry, transport }).getAddresses();
const wallet = createWalletClient({ chain: foundry, transport, account: acct });
for (const [name, bytecode, target] of [
  ['Announcer', ERC5564_BYTECODE, '0x55649E01B5Df198D18D95b5cc5051630cfD45564'],
  ['Registry', ERC6538_BYTECODE, '0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538'],
]) {
  const hash = await wallet.deployContract({ abi: [], bytecode });
  const r = await pub.waitForTransactionReceipt({ hash });
  const code = await pub.getCode({ address: r.contractAddress });
  await test.setCode({ address: target, bytecode: code });
  console.log(name, 'at', target, 'code bytes', (code.length - 2) / 2);
}
