export const ANNOUNCER = '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as const;
export const REGISTRY = '0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538' as const;

export const announcerAbi = [
  {
    type: 'event',
    name: 'Announcement',
    anonymous: false,
    inputs: [
      { indexed: true, name: 'schemeId', type: 'uint256' },
      { indexed: true, name: 'stealthAddress', type: 'address' },
      { indexed: true, name: 'caller', type: 'address' },
      { indexed: false, name: 'ephemeralPubKey', type: 'bytes' },
      { indexed: false, name: 'metadata', type: 'bytes' },
    ],
  },
  {
    type: 'function',
    name: 'announce',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'schemeId', type: 'uint256' },
      { name: 'stealthAddress', type: 'address' },
      { name: 'ephemeralPubKey', type: 'bytes' },
      { name: 'metadata', type: 'bytes' },
    ],
    outputs: [],
  },
] as const;

export const registryAbi = [
  {
    type: 'event',
    name: 'StealthMetaAddressSet',
    anonymous: false,
    inputs: [
      { indexed: true, name: 'registrant', type: 'address' },
      { indexed: true, name: 'schemeId', type: 'uint256' },
      { indexed: false, name: 'stealthMetaAddress', type: 'bytes' },
    ],
  },
  {
    type: 'function',
    name: 'registerKeys',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'schemeId', type: 'uint256' },
      { name: 'stealthMetaAddress', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'stealthMetaAddressOf',
    stateMutability: 'view',
    inputs: [
      { name: 'registrant', type: 'address' },
      { name: 'schemeId', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bytes' }],
  },
] as const;
