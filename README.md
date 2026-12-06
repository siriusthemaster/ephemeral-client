# ephemeral client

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

## License

MIT, see [LICENSE](LICENSE).
