# ephemeral client

[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![live](https://img.shields.io/badge/live-app.ephemeral.money-blue)](https://app.ephemeral.money)

Receive and send ERC-5564 stealth payments on Ethereum, and withdraw them without linking them back to you. A static web app: no server, no account, keys live in the browser tab only.

Live: https://app.ephemeral.money (also at https://ephemeral.money/app/beta/). Docs: https://ephemeral.money/docs/

## What it does

- **Keys.** One `personal_sign` of a fixed message (`src/lib/stealth.ts`, `KEY_MESSAGE_V1`), signed twice to check that the wallet is deterministic. `p_spend = keccak256(r) mod n`, `p_view = keccak256(min(s, n - s)) mod n`, so both valid forms of one signature give one key, the same as the ScopeLift SDK for every low-S signature. Both signatures must recover to the connected account. Keys made from the other form of a signature by older builds are still found.
- **Send.** Announce first (ERC-5564 Announcer), then transfer. Only the exact ERC-5564 scheme 1 meta-address is accepted (two compressed keys, both on the curve); a malformed one is refused before any payment. A payment is sent only after its announcement succeeded on chain, and Finish payment cannot pay twice. Finish keeps the per-address lock alive while a payment is in flight and checks the one-time address again before the payment is broadcast.
- **Scan.** Announcements from Blockscout's public API or `eth_getLogs` over your RPC; the view-tag test runs on your device.
- **Chain evidence** (`src/lib/funding.ts`). An announcement is a claim anyone can make. What reached a payment address and who sent it are read from the chain, never from announcement metadata alone.
- **Withdraw** with the H1 to H5 policy (`src/lib/guards.ts`). Closed by default: your key wallet, any wallet that published your meta-address, and every payer read from the chain are blocked as destinations. A payment that came through a contract locks Withdraw, since its real payer cannot be read. Gas sources, past withdrawals and timing are checked too. Destinations nothing comes back from (zero address, burn addresses, precompiles, the Announcer, the Registry) are blocked.
- **Reads.** Everything that carries your payment addresses goes to the RPC endpoint in Settings (or the default) and never to your wallet's provider.
- **Networks.** Ethereum mainnet and Sepolia; Arbitrum, Base and Elysium in beta. `?dev=1` adds a local anvil chain.

## Build

Node 20 or later.

```
npm ci
npm run build              # served from /app/beta/ (the path on ephemeral.money)
BASE=/ npm run build       # standalone, served from /
```

The output is in `dist/`. `public/_headers` sets a strict Content-Security-Policy, no framing and no referrer; keep it when you host the build.

## Test

```
npm test                   # unit tests: crypto cross-checked against @scopelift/stealth-address-sdk, the H1 to H5 guards, scan, funding, send
```

End to end on a local chain (needs Foundry's `anvil`):

```
anvil &
npx tsx test/e2e-setup.mjs                  # canonical Announcer and Registry on anvil
BASE=/ npm run build && npx vite preview --port 4180 &
node test/e2e.mjs http://localhost:4180 ./shots
```

`examples/stealth-viem.ts` is a short, tested walk through the protocol with viem only.

## Security

See [SECURITY.md](SECURITY.md). Please report vulnerabilities privately, not in public issues.

## Changelog

### 0.2.21-beta (6 Dec 2026), Finish lock

- Finish payment keeps the per-address lock alive while a payment is in flight, so a wallet prompt that stays open longer than 10 minutes cannot let a second tab pay the same address. A lock with nothing in flight still expires after 10 minutes.
- The one-time address and the account are read again right before the wallet is asked to broadcast; a payment is not sent when the address is no longer payable.

### 0.2.20-beta (25 Nov 2026), bug bounty fixes

- H1 blocks when the registry lookup for the destination fails, even when the registrant list was read.
- H5 blocks when the registry lookup for a gas sender fails, even when the registrant list was read.
- H5 checks an ETH sender that also sent a token in the same transaction against your linked wallets.
- ETH that a contract sent to a payment address locks Withdraw (H2), like a token a contract sent.
- Finish payment waits until the account's transaction with the nonce read before the wallet was asked is mined, and every tab sees what any tab asked the wallet to pay, so a payment that is sent but not visible yet is never paid twice.
- Right before a withdrawal is signed, the destination and the gas senders are read from the ERC-6538 registry again; the registrant list is read again after 10 minutes.
- The EIP-4788 beacon roots contract, the EIP-2935 block hash history contract and the L2 alias of every blocked destination are blocked as destinations.
- H3 compares a destination with your payments on every network scanned in the same tab.
- H3 no longer warns when a payment goes again where it already sent something itself (a retry after a failed transaction, the next token); H1 for a registered destination and H2 for an address that only announced a payment no longer claim a link the chain does not show.
- The default scan reads every block above the newest announcement Blockscout lists from the node, so a stalled Blockscout log index no longer hides payments.
- Without an explorer, the token history of a payment address is read a few ranges at a time and within 4,000 requests; beyond that Withdraw says to set an RPC that answers wider ranges.
- Settings and SECURITY.md state that the H1 to H5 checks read the chain through the RPC endpoint you choose.
- On Arbitrum, the ETH withdrawal quote estimates gas for the amount really sent, with a margin, and never falls back to 21,000 gas.

## License

MIT, see [LICENSE](LICENSE).
