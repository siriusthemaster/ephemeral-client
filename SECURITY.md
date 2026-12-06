# Security

## Reporting a vulnerability

Email **security@ephemeral.money** with the steps to reproduce, the build you tested (the version is in the app footer) and what an attacker gains. Please do not open a public issue for a vulnerability.

We confirm receipt and give a first answer within 72 hours. Scope, rules and severity levels are on the bug bounty page: https://ephemeral.money/docs/security/bug-bounty/

## What this client trusts

- Your keys are made in the browser tab from one wallet signature and are never sent anywhere.
- Reads that carry your payment addresses go only to the RPC endpoint in Settings (or the default one), never to your wallet's provider. An RPC you set yourself is one you chose to trust.
- The withdrawal checks H1 to H5 read the chain through that same endpoint (the payers, the gas senders, the ERC-6538 registry and, with Blockscout on, your past withdrawals from Blockscout). They are as reliable as that endpoint: one that answers falsely can make a check pass. The client does not compare its answers with a second source.
- The collector check (H3) knows your payments on the networks you scanned in the current tab, not on networks you have not scanned there.
- The stated limits of the withdrawal checks are documented at https://ephemeral.money/docs/security/stated-limits/
