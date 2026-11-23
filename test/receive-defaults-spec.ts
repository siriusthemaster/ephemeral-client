// D12: the receive side withdrawal defaults (H1 to H5 and timing) as a wallet agnostic spec with conformance vectors.
// Built from the client's own policy engine (src/lib/guards.ts), so the shared file can never drift from what the
// client does. `npx tsx test/make-receive-defaults.ts` writes test/fixtures/receive-defaults.json;
// test/receive-defaults.test.ts checks that the file, the engine and this builder agree.
import type { Hex } from 'viem';
import { withdrawChecks, blocking, warnings, POLICY, DEFAULT_POLICY, type GuardInput, type Policy } from '../src/lib/guards';

// Fixed clock, so the vectors are reproducible.
export const NOW = 1_792_000_000_000;
const HOUR = 3_600_000;

const STEALTH = '0x1111111111111111111111111111111111111111' as Hex; // the payment address being withdrawn
const KEY_WALLET = '0x2222222222222222222222222222222222222222' as Hex; // signed the keys and registered them
const PAYER = '0x3333333333333333333333333333333333333333' as Hex; // sender of the payment transaction
const OTHER_STEALTH = '0x4444444444444444444444444444444444444444' as Hex; // another payment address of the same user
const USED = '0x5555555555555555555555555555555555555555' as Hex; // where another payment was already withdrawn
const FRESH = '0x6666666666666666666666666666666666666666' as Hex; // a destination with no link to the user
const CALLER = '0x7777777777777777777777777777777777777777' as Hex; // caller of the Announcer (a router), also a payer
const REGISTRANT = '0x8888888888888888888888888888888888888888' as Hex; // another wallet that published the meta address
const FUNDER = '0x9999999999999999999999999999999999999999' as Hex; // sent the funds, while a relayer announced
const TOKEN = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Hex; // the token contract of a token payment
const OTHER_PAYER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex; // paid another payment of the same user

const base: GuardInput = {
  destination: FRESH,
  stealthAddress: STEALTH,
  walletAddress: KEY_WALLET,
  registrants: [],
  payer: PAYER,
  payers: [CALLER],
  payerKnown: true,
  ownStealthAddresses: [STEALTH, OTHER_STEALTH],
  usedDestinations: [USED],
  historyComplete: true,
  receivedAt: NOW - 2 * HOUR,
  isToken: false,
  hasGas: true,
  now: NOW,
};

type Case = { name: string; note: string; input: GuardInput; policy?: Policy };
/** A token with contract code whose move to the payment address left a standard Transfer log. */
const STANDARD = { hasCode: true, standardTransfer: true };

export const CASES: Case[] = [
  { name: 'clean', note: 'Fresh destination, payer known, history complete, received 2 hours ago.', input: base },
  { name: 'h1-key-wallet', note: 'Destination is the wallet that signed the stealth keys.', input: { ...base, destination: KEY_WALLET } },
  { name: 'h1-key-wallet-lowercase', note: 'Same wallet, pasted in lowercase: still blocked.', input: { ...base, destination: KEY_WALLET.toLowerCase() } },
  {
    name: 'h1-registrant',
    note: 'Destination published this meta address in the ERC-6538 registry.',
    input: { ...base, destination: REGISTRANT, registrants: [REGISTRANT] },
  },
  {
    name: 'h1-key-wallet-unknown',
    note: 'The key wallet is not known, so no destination can be checked against it: fail safe.',
    input: { ...base, walletAddress: undefined },
  },
  { name: 'h2-payer', note: 'Destination is the transaction sender that paid.', input: { ...base, destination: PAYER } },
  { name: 'h2-announcement-caller', note: 'Destination is the contract or wallet that called the Announcer.', input: { ...base, destination: CALLER } },
  {
    name: 'h2-funder-relayed',
    note: 'A relayer called the Announcer, another address funded the payment. Payers are read from the payment on chain (the sender of each transaction or Transfer log that funded the address), not only from the announcement.',
    input: { ...base, payer: undefined, payers: [CALLER, FUNDER], destination: FUNDER },
  },
  {
    name: 'h2-payer-unknown',
    note: 'The payer has not been read yet: fail safe, withdraw stays locked.',
    input: { ...base, payer: undefined, payers: [], payerKnown: false },
  },
  {
    name: 'h2-payer-known-no-address',
    note: 'Marked as read, but no payer address was passed in: nothing to compare against, so fail safe, withdraw stays locked.',
    input: { ...base, payer: undefined, payers: [], payerKnown: true },
  },
  {
    name: 'h2-payer-unknown-integrator-warn',
    note: 'An integrator that relaxed H2 to a warning still blocks while the payer is unknown.',
    input: { ...base, payer: undefined, payers: [], payerKnown: false },
    policy: { H2: 'warn' },
  },
  {
    name: 'h2-integrator-warn',
    note: 'Since 1.4.0 H2 has no setting, like H1: a policy that asks for a warning is ignored and the payer stays blocked.',
    input: { ...base, destination: PAYER },
    policy: { H2: 'warn' },
  },
  {
    name: 'h2-any-known-payer',
    note: 'Every known payer blocks, not only the first one: here the destination is the second funder read from the chain.',
    input: { ...base, payers: [CALLER, FUNDER], destination: FUNDER },
  },
  { name: 'h3-own-stealth', note: 'Destination is another payment address of the same user.', input: { ...base, destination: OTHER_STEALTH } },
  { name: 'h3-reused-destination', note: 'Another payment was already withdrawn to this destination.', input: { ...base, destination: USED } },
  {
    name: 'h3-history-incomplete',
    note: 'Past withdrawals could not be read, so the destination cannot be confirmed as unused.',
    input: { ...base, historyComplete: false },
  },
  { name: 'h5-token-no-gas', note: 'Token payment with no ETH for gas: never top it up from a linked wallet.', input: { ...base, isToken: true, token: STANDARD, hasGas: false } },
  {
    name: 'h5-token-with-gas',
    note: 'Token payment that carries its own gas: the ETH on it was read from the chain and came from the payer, not from a wallet linked to the user.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, gasFrom: [PAYER], tokenAddress: TOKEN },
  },
  {
    name: 'h5-gas-from-key-wallet',
    note: 'Token payment whose ETH for gas came from the key wallet: holding ETH is not enough, the gas source links the payment to its owner.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, gasFrom: [KEY_WALLET], tokenAddress: TOKEN },
  },
  {
    name: 'h5-gas-from-own-payment',
    note: 'Token payment whose ETH for gas came from another payment address of the same user.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, gasFrom: [OTHER_STEALTH], tokenAddress: TOKEN },
  },
  {
    name: 'h5-gas-from-used-destination',
    note: 'Token payment whose ETH for gas came from an address another payment was withdrawn to.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, gasFrom: [USED], tokenAddress: TOKEN },
  },
  {
    name: 'h5-gas-from-other-payer',
    note: 'Token payment whose ETH for gas came from the payer of another payment of the same user: it may tie the two payments together, so the wallet warns.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, gasFrom: [OTHER_PAYER], otherPayers: [OTHER_PAYER], tokenAddress: TOKEN },
  },
  {
    name: 'h5-gas-source-unknown',
    note: 'Token payment with ETH for gas, but where that ETH came from was not read: the wallet warns.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, tokenAddress: TOKEN },
  },
  {
    name: 'h5-asset-unknown-gas-from-key-wallet',
    note: 'Asset not fully read, and the ETH on the address came from the key wallet: blocked like a token payment.',
    input: { ...base, assetUnknown: true, hasGas: true, gasFrom: [KEY_WALLET] },
  },
  {
    name: 'h5-asset-unknown-no-gas',
    note: 'What the payment address received could not be read from the chain (announcement metadata is often too short to name it): it counts as a token payment, so with no ETH for gas it is never topped up.',
    input: { ...base, assetUnknown: true, hasGas: false },
  },
  {
    name: 'h5-asset-unknown-with-gas',
    note: 'Asset not fully read, ETH for gas present: the wallet warns that it may also hold a token.',
    input: { ...base, assetUnknown: true, hasGas: true },
  },
  {
    name: 'token-no-code',
    note: 'The token address from the announcement has no contract code: the token is never withdrawn.',
    input: { ...base, isToken: true, token: { hasCode: false, standardTransfer: false }, hasGas: true },
  },
  {
    name: 'token-not-confirmed',
    note: 'The token contract has not been read: fail safe, withdraw stays locked.',
    input: { ...base, isToken: true, hasGas: true },
  },
  {
    name: 'token-non-standard',
    note: 'The token arrived without a standard Transfer log: its moves may not show in public history, so the wallet warns and H3 is never ok.',
    input: { ...base, isToken: true, token: { hasCode: true, standardTransfer: false }, hasGas: true },
  },
  { name: 'timing-under-an-hour', note: 'Received 10 minutes ago: advice to wait.', input: { ...base, receivedAt: NOW - 10 * 60_000 } },
  { name: 'zero-address', note: 'Funds sent to the zero address are lost.', input: { ...base, destination: '0x0000000000000000000000000000000000000000' } },
  { name: 'burn-address', note: 'Funds sent to the 0x...dEaD burn address are lost.', input: { ...base, destination: '0x000000000000000000000000000000000000dEaD' } },
  {
    name: 'erc5564-announcer',
    note: 'The ERC-5564 Announcer contract: nothing sent there comes back.',
    input: { ...base, destination: '0x55649E01B5Df198D18D95b5cc5051630cfD45564' },
  },
  {
    name: 'erc5564-announcer-uppercase',
    note: 'The same contract pasted in capitals: still blocked, in any letter case.',
    input: { ...base, destination: '0x55649E01B5DF198D18D95B5CC5051630CFD45564' },
  },
  {
    name: 'erc6538-registry',
    note: 'The ERC-6538 Registry contract: nothing sent there comes back.',
    input: { ...base, destination: '0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538' },
  },
  {
    name: 'precompile-01',
    note: 'The precompile at 0x...01 (ecrecover): nothing sent there comes back.',
    input: { ...base, destination: '0x0000000000000000000000000000000000000001' },
  },
  {
    name: 'precompile-11',
    note: 'The precompile at 0x...11, the last one blocked: nothing sent there comes back.',
    input: { ...base, destination: '0x0000000000000000000000000000000000000011' },
  },
  {
    name: 'token-contract',
    note: 'A token withdrawal to the token contract itself: the tokens are stuck there for good.',
    input: { ...base, isToken: true, token: STANDARD, hasGas: true, gasFrom: [PAYER], tokenAddress: TOKEN, destination: TOKEN },
  },
  { name: 'self', note: 'Destination is the payment address itself.', input: { ...base, destination: STEALTH } },
  { name: 'invalid-address', note: 'Not an Ethereum address.', input: { ...base, destination: 'not an address' } },
];

/** Evidence from the public rescan (ephemeral.money/docs/research/method, 12.10.2026). Only rules with a measured number get one. */
const EVIDENCE: Record<string, string | null> = {
  H1: '9,709 withdrawals went straight to the wallet that registered the keys.',
  H2: null,
  H3: '45.77% of single withdrawals end in one of 3,793 collector clusters.',
  H4: null,
  H5: null,
  time: null,
};

const INPUTS: Record<string, string[]> = {
  H1: ['walletAddress', 'registrants'],
  H2: ['payer', 'payers', 'payerKnown'],
  H3: ['ownStealthAddresses', 'usedDestinations', 'historyComplete', 'token'],
  H4: [],
  H5: ['isToken', 'assetUnknown', 'hasGas', 'gasFrom', 'otherPayers'],
  time: ['receivedAt', 'now'],
};

export function evaluate(c: Case) {
  const checks = withdrawChecks(c.input, c.policy ?? DEFAULT_POLICY);
  return {
    checks: checks.map((x) => ({ id: x.id, level: x.level })),
    blocked: blocking(checks),
    warnings: warnings(checks).map((x) => x.id),
  };
}

export function buildReceiveDefaults() {
  return {
    name: 'Receive side withdrawal defaults for ERC-5564 stealth payments',
    version: '1.4.0',
    date: '2026-10-31',
    scope:
      'Checks a wallet runs before it moves funds out of a stealth address. They protect the one thing stealth addresses hide: that the receiving address belongs to you. Sender, amount and time stay public.',
    source: 'ephemeral client 0.2.11-beta, src/lib/guards.ts',
    method: 'https://ephemeral.money/docs/research/method',
    measured: '38.92% of 25,057 withdrawn stealth addresses on Ethereum mainnet link back to their owner, mostly through withdrawal habits.',
    levels: {
      block: 'The wallet refuses the withdrawal. No override in the default policy.',
      warn: 'The wallet asks for an explicit confirmation.',
      fixed: 'Not a check on the destination: the wallet always behaves this way.',
      ok: 'The check passed.',
    },
    defaultPolicy: { ...DEFAULT_POLICY },
    integratorOptions: {},
    failSafe: [
      'Destinations nothing comes back from (the zero address, the 0x...dEaD burn address, the precompiles 0x...01 to 0x...11, the ERC-5564 Announcer and the ERC-6538 Registry, and for a token withdrawal the token contract itself) are blocked before any other check, in any letter case.',
      'H1 blocks every destination while the key wallet is unknown.',
      'H2 has no setting: every known payer is blocked as a destination, like H1.',
      'H2 blocks every destination while the payer has not been read, or when no payer address was passed in, under any policy.',
      'Payers come from the chain: the sender of each transaction that sent ETH to the payment address, the sender of each Transfer log to it and of the transaction that carried it, plus the caller and sender of every announcement for it. Until every one of them is read, the payer counts as not read.',
      'The asset and the amount come from the chain, never from announcement metadata alone. A payment whose asset could not be read counts as a token payment for H5.',
      'For a token payment, holding ETH for gas is not enough: H5 blocks when that ETH came from the key wallet, a registrant, another payment address of the user or a destination their payments went to, warns when it came from the payer of another of their payments, and warns while its source has not been read.',
      'H3 warns while past withdrawals could not be read completely.',
      'A token is withdrawn only after contract code at its address is confirmed; without a standard Transfer log the wallet warns and H3 is never ok.',
    ],
    rules: POLICY.map((p) => ({ ...p, inputs: INPUTS[p.id] ?? [], evidence: EVIDENCE[p.id] ?? null })),
    vectors: CASES.map((c) => ({
      name: c.name,
      note: c.note,
      policy: c.policy ?? null,
      input: c.input,
      expect: evaluate(c),
    })),
  };
}
