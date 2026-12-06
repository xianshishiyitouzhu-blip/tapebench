/**
 * Official X Layer Mainnet (chainId 196, TapeOut area code 2) constants.
 * Cross-verified against TapeOutProtocol/TapeKit (kernel/src/config.js),
 * TAP-02 / TAP-10, and live X Layer Mainnet state reads.
 */

export const ERC1967_IMPL_SLOT =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export const XLAYER = Object.freeze({
  chainId: 196,
  area: 2,
  key: 'xlayer',
  name: 'X Layer Mainnet',
  currency: 'OKB',
  explorerBase: 'https://www.oklink.com/xlayer',
  contracts: Object.freeze({
    factory: '0x1f09daefa827f02cbb40967cc91b259763760761',
    circuitBeacon: '0xf70d1ed4f62cf3780157b0b421b7e2f45bd0991c',
    circuitImpl: '0x977f217887e085d298cb3819cdad5a0ee35f29b2',
    transistorBeacon: '0x1059ad62cabb6a6925bb65aa617300556c60a51b',
    transistorImpl: '0x265bf10fab9ddec0ee0a649c6b9db845f1b9a06b',
    opener: '0x536add8f30f03b69f6fbf29d425a816a0dc50106',
    siteRegistry: '0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6',
    domainBinding: '0x68809fd2fb343aa57d0aeb7f33defe477c9666f9',
  }),
  expectedImpls: Object.freeze({
    factory: Object.freeze([
      '0x336e9f0f4c3fee7c8c803377e4dea00293f4ae2a',
      '0xb41c1e7602eb5734be2430b72178ccb814a5293d',
    ]),
    circuitBeacon: Object.freeze(['0x977f217887e085d298cb3819cdad5a0ee35f29b2']),
    transistorBeacon: Object.freeze(['0x265bf10fab9ddec0ee0a649c6b9db845f1b9a06b']),
    siteRegistry: Object.freeze(['0xa85c4143d1d4a77f54b8e4ecc9e6d1418afea45f']),
    domainBinding: Object.freeze(['0x5ebf29b80789e548907c707530c3c7607c4347df']),
  }),
  rpcs: Object.freeze([
    Object.freeze({ url: 'https://rpc.xlayer.tech', operator: 'okx', maxBatch: 10 }),
    Object.freeze({ url: 'https://xlayer.drpc.org', operator: 'drpc', maxBatch: 3 }),
    Object.freeze({ url: 'https://xlayerrpc.okx.com', operator: 'okx', maxBatch: 10 }),
  ]),
});

/** Exact 4-byte function selectors matching TapeOut / TAP-02 / TapeKit contracts. */
export const SELECTORS = Object.freeze({
  // Factory
  cpuCount: '0xa94da8a7',        // cpuCount()
  cpuAt: '0x4bc7cbbd',           // cpuAt(uint256)
  isCPU: '0x5f5a364f',           // isCPU(address)
  isSealed: '0x631f9852',        // isSealed()
  owner: '0x8da5cb5b',           // owner()
  implementation: '0x5c60da1b',  // implementation()

  // Processor (Circuits NFT + NetlistVM)
  name: '0x06fdde03',            // name()
  nextId: '0x61b8ce8c',          // nextId()
  ownerOf: '0x6352211e',         // ownerOf(uint256)
  circuitInfo: '0x084d60f1',     // circuitInfo(uint256)
  netlist: '0x3fc4be56',         // netlist(uint256)
  eval: '0x934d06ea',            // eval(uint256,bytes)
  step: '0xe8281a1a',            // step(uint256,bytes,bytes)
  tapeout: '0x7bd3ac1d',         // tapeout(bytes,uint32,uint32)

  // Container Opener (ERC-6551)
  accountOf: '0x0c1905e5',       // accountOf(address,uint256)
  isOpened: '0x8b508494',        // isOpened(address,uint256)

  // SiteRegistry (DeWEB)
  pathCount: '0xb554782b',       // pathCount(address)
  pathsRange: '0xb056072c',      // pathsRange(address,uint256,uint256)
  fileInfo: '0x6c609107',        // fileInfo(address,string)
  read: '0xccaa7afb',            // read(address,string)
  readRange: '0x15a4cae2',       // readRange(address,string,uint256,uint256)
  fallbackPath: '0xa76c7713',    // fallbackPath(address)

  // DomainBinding
  isContainerLive: '0xdcca979e',    // isContainerLive(address)
  containerPaidUntil: '0x9ebfd859', // containerPaidUntil(address)
  monthlyFee: '0x8cfd3e40',         // monthlyFee()
});

/** Curated featured live X Layer processors verified on mainnet. */
export const FEATURED_CPUS = Object.freeze([
  { index: 0, label: 'OnlyTestXLayer', category: 'DeWEB + Combinational' },
  { index: 1, label: 'My4004', category: 'REF + Sequential LATCH' },
  { index: 2, label: 'Xehemoth', category: 'Live DeWEB Site (1.2.2.tape)' },
  { index: 3, label: 'TapeOut', category: 'Core Circuits' },
  { index: 6, label: 'TapeKit', category: 'Kernel Reference' },
  { index: 486, label: 'Payguard Circuits', category: 'DeFi Risk Policy' },
  { index: 487, label: 'HiLo on Tape', category: 'On-Chain Game' },
  { index: 489, label: 'LawChip', category: 'Large 2,017-Gate Circuit' },
  { index: 491, label: 'DECAP', category: 'Multi-Pin Logic (66-in)' },
]);

/** Empirical EVM gas model derived from TAP-02 §Security Considerations. */
export const GAS_MODEL = Object.freeze({
  baseEvalGas: 24_000,
  gasPerGate: 2_317,
  gasPerLatch: 420,
  gasPerRefFrame: 4_800,
  sstore2ChunkBytes: 24_000,
  sstore2GasPerByte: 205,
  sstore2ChunkOverhead: 36_000,
  xlayerBlockGasLimit: 30_000_000,
});
