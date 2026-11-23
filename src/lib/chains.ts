import { arbitrum, base, baseSepolia, mainnet, sepolia, type Chain } from 'viem/chains';
import { defineChain } from 'viem';

export type Net = {
  key: 'mainnet' | 'sepolia' | 'base' | 'baseSepolia' | 'elysium' | 'arbitrum' | 'local';
  label: string;
  chain: Chain;
  rpc: string;
  blockscout: string | null; // API base for announcement logs; null = read logs over RPC
  explorer: string;
  announcerStartBlock: bigint;
  /** Blocks in one day, for scans labelled in days. Default 7,200 (12 s blocks, Ethereum). Base makes a block every 2 s
   * (bug bounty 8 Nov: "Last 7 days" on Base reached back about 28 hours over RPC). */
  blocksPerDay?: bigint;
  dev?: boolean;
  /** D13: an L2 beta network. Hidden from the Network list and from wallet chain switches unless the page is opened with ?l2. */
  beta?: boolean;
};

// Elysium, the HYPE L2 from Kinetiq (0.2.16). Public RPC as listed on chainlist.org for chain 99901; the explorer is
// partner-gated, so scans and checks read over RPC (no Blockscout API).
const elysium = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.elysium.kinetiq.xyz'] } },
});

const local = defineChain({
  id: 31337,
  name: 'Local',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
});

export const NETS: Net[] = [
  {
    key: 'mainnet',
    label: 'Ethereum',
    chain: mainnet,
    rpc: 'https://ethereum-rpc.publicnode.com',
    blockscout: 'https://eth.blockscout.com/api/v2',
    explorer: 'https://etherscan.io',
    announcerStartBlock: 20042207n,
  },
  {
    key: 'sepolia',
    label: 'Sepolia',
    chain: sepolia,
    rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    blockscout: 'https://eth-sepolia.blockscout.com/api/v2',
    explorer: 'https://sepolia.etherscan.io',
    announcerStartBlock: 5486597n,
  },
  // D13 (Base, beta). The Announcer and the Registry sit at the same addresses as on Ethereum (CREATE2 through 0x4e59).
  // Start blocks are the creation blocks read from the explorer on 2026-11-04 (Announcer first, Registry later on Base Sepolia).
  {
    key: 'base',
    label: 'Base (beta)',
    chain: base,
    rpc: 'https://mainnet.base.org',
    blockscout: 'https://base.blockscout.com/api/v2',
    explorer: 'https://basescan.org',
    announcerStartBlock: 15502414n,
    blocksPerDay: 43_200n,
    beta: true,
  },
  {
    key: 'baseSepolia',
    label: 'Base Sepolia (beta)',
    chain: baseSepolia,
    rpc: 'https://sepolia.base.org',
    blockscout: 'https://base-sepolia.blockscout.com/api/v2',
    explorer: 'https://sepolia.basescan.org',
    announcerStartBlock: 7552655n,
    blocksPerDay: 43_200n,
    beta: true,
  },
  // Elysium (beta, 0.2.16). The Announcer and the Registry sit at the same addresses as on Ethereum (CREATE2 through
  // 0x4e59), deployed on 5 Nov 2026 (Announcer in block 781319, Registry in 781450), read over RPC on 9 Nov. Blocks come
  // about every 0.15 s (2,282,120 blocks from 5 Nov 07:56 to 9 Nov 08:18 UTC).
  {
    key: 'elysium',
    label: 'Elysium (beta)',
    chain: elysium,
    rpc: 'https://rpc.elysium.kinetiq.xyz',
    blockscout: null,
    explorer: '',
    announcerStartBlock: 781319n,
    blocksPerDay: 567_000n,
    beta: true,
  },
  // Arbitrum One (beta, 0.2.17). The Announcer and the Registry sit at the same addresses as on Ethereum (CREATE2 through
  // 0x4e59, same deployer 0x967e...2dbb as on Ethereum): Announcer created in block 219468264, Registry in 219468267
  // (7 Jun 2024), read with the Etherscan contract creation lookup on 9 Nov 2026; both source verified on Arbiscan.
  // RPC is viem's default for Arbitrum One. The Blockscout API could not be reached from the build environment on 9 Nov,
  // so it is not used yet: scans and checks read over RPC, as on Elysium. Blocks: viem's block time is 250 ms, i.e. at
  // most 345,600 a day; Etherscan counted 289,017 blocks from 8 to 9 Nov 00:00 UTC (299,568 a day over 7 days, 305,293
  // over 30). The 250 ms ceiling is used so a scan labelled in days always reaches back at least that many days.
  {
    key: 'arbitrum',
    label: 'Arbitrum (beta)',
    chain: arbitrum,
    rpc: 'https://arb1.arbitrum.io/rpc',
    blockscout: null,
    explorer: 'https://arbiscan.io',
    announcerStartBlock: 219468264n,
    blocksPerDay: 345_600n,
    beta: true,
  },
  {
    key: 'local',
    label: 'Local (dev)',
    chain: local,
    rpc: 'http://127.0.0.1:8545',
    blockscout: null,
    explorer: '',
    announcerStartBlock: 0n,
    dev: true,
  },
];

export const netByKey = (k: string) => NETS.find((n) => n.key === k) ?? NETS[0];
export const netByChainId = (id: number) => NETS.find((n) => n.chain.id === id);

/** Whether a network may be offered: dev networks only with ?dev, L2 beta networks only with ?l2 (or ?dev). */
export const netVisible = (n: Net, flags: { dev: boolean; l2: boolean }) =>
  (!n.dev || flags.dev) && (!n.beta || flags.l2 || flags.dev);
