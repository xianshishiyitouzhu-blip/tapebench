/**
 * Live X Layer Mainnet (chainId 196) TapeOut & DeWEB Client.
 *
 * Features:
 *  - Dual-operator JSON-RPC consensus verification (OKX + dRPC)
 *  - ERC-1967 implementation & beacon seal auditing (fail-closed per TapeKit SPEC §5)
 *  - Live processor registry browsing across all X Layer TapeOut CPUs
 *  - Recursive REF-resolving TAP-02 netlist loader
 *  - Live on-chain eval()/step() bit-for-bit TAP-02 parity certifier
 *  - Live DeWEB (<id>.2.<cpu>.tape) ERC-6551 SiteRegistry inspector & SHA-256 byte verifier
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import { bytesToHex, decodeResult, encodeCall, hexToBytes, normalizeAddress } from './abi.js';
import { ERC1967_IMPL_SLOT, FEATURED_CPUS, SELECTORS, XLAYER } from './constants.js';
import {
  OP,
  analyzeCircuit,
  beatCircuit,
  buildSchematicGraph,
  decodeNetlist,
  encodeNetlist,
  evalBytes,
  loadCircuit,
  packBits,
  refKey,
  stepBytes,
  unpackBits,
} from './tap02.js';

dns.setDefaultResultOrder('ipv4first');

const DEFAULT_TIMEOUT_MS = 10_000;
const CHUNK_READ_BYTES = 96 * 1024;

export class XLayerClient {
  constructor(options = {}) {
    this.rpcs = options.rpcs ?? XLAYER.rpcs;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this._cpuCache = new Map();
  }

  async rpcRequest(rpcUrl, method, params = []) {
    const res = await this.fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`RPC HTTP ${res.status} (${rpcUrl})`);
    const json = await res.json();
    if (json.error) {
      const err = new Error(json.error.message || 'RPC execution error');
      err.code = json.error.code;
      err.data = json.error.data;
      throw err;
    }
    return json.result;
  }

  async rpcCall(method, params = [], preferredUrl = null) {
    const urls = preferredUrl ? [preferredUrl, ...this.rpcs.map((r) => r.url).filter((u) => u !== preferredUrl)] : this.rpcs.map((r) => r.url);
    let lastErr = null;
    for (const url of urls) {
      try {
        const result = await this.rpcRequest(url, method, params);
        return { result, rpcUrl: url };
      } catch (err) {
        lastErr = err;
        // Propagate EVM revert immediately instead of retrying another RPC
        if (/revert|execution reverted|has latch|no circuit/i.test(err.message)) {
          throw err;
        }
      }
    }
    throw lastErr || new Error('All X Layer RPC endpoints failed');
  }

  async ethCall(to, data, blockTag = 'latest', preferredUrl = null) {
    const { result } = await this.rpcCall('eth_call', [{ to: normalizeAddress(to), data }, blockTag], preferredUrl);
    return result;
  }

  async batchEthCalls(calls, blockTag = 'latest') {
    const primary = this.rpcs[0];
    const maxBatch = primary.maxBatch || 10;
    const results = new Array(calls.length).fill(null);

    for (let i = 0; i < calls.length; i += maxBatch) {
      const chunk = calls.slice(i, i + maxBatch);
      const payload = chunk.map((c, idx) => ({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'eth_call',
        params: [{ to: normalizeAddress(c.to), data: c.data }, blockTag],
      }));

      try {
        const res = await this.fetchImpl(primary.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const arr = await res.json();
        if (Array.isArray(arr)) {
          for (const item of arr) {
            const idx = (item.id || 1) - 1;
            results[i + idx] = item.error ? null : item.result;
          }
          continue;
        }
      } catch {
        // Fall back to sequential calls on batch failure
      }

      for (let j = 0; j < chunk.length; j++) {
        try {
          results[i + j] = await this.ethCall(chunk[j].to, chunk[j].data, blockTag);
        } catch {
          results[i + j] = null;
        }
      }
    }

    return results;
  }

  /**
   * Verify X Layer Mainnet TapeOut proxy implementations, beacons, and
   * dual-operator (OKX + dRPC) consensus on cpuCount() and latest block.
   */
  async checkNetworkSeal() {
    const c = XLAYER.contracts;
    const primaryUrl = this.rpcs[0].url;
    const secondaryUrl = this.rpcs[1]?.url;

    const [chainIdHex, blockHex, cpuCountHex, factorySlot, registrySlot, bindingSlot, circuitBeaconImplHex, transistorBeaconImplHex] =
      await Promise.all([
        this.rpcRequest(primaryUrl, 'eth_chainId'),
        this.rpcRequest(primaryUrl, 'eth_blockNumber'),
        this.ethCall(c.factory, SELECTORS.cpuCount, 'latest', primaryUrl),
        this.rpcRequest(primaryUrl, 'eth_getStorageAt', [c.factory, ERC1967_IMPL_SLOT, 'latest']),
        this.rpcRequest(primaryUrl, 'eth_getStorageAt', [c.siteRegistry, ERC1967_IMPL_SLOT, 'latest']),
        this.rpcRequest(primaryUrl, 'eth_getStorageAt', [c.domainBinding, ERC1967_IMPL_SLOT, 'latest']),
        this.ethCall(c.circuitBeacon, SELECTORS.implementation, 'latest', primaryUrl),
        this.ethCall(c.transistorBeacon, SELECTORS.implementation, 'latest', primaryUrl),
      ]);

    const chainId = Number(BigInt(chainIdHex));
    const blockNumber = Number(BigInt(blockHex));
    const cpuCount = Number(BigInt(cpuCountHex));

    const addrOf = (word) => '0x' + String(word).slice(-40).toLowerCase();
    const checks = [
      {
        name: 'ProcessorFactory (ERC-1967)',
        proxy: c.factory,
        liveImpl: addrOf(factorySlot),
        expected: XLAYER.expectedImpls.factory,
      },
      {
        name: 'CircuitBeacon',
        proxy: c.circuitBeacon,
        liveImpl: decodeResult(['address'], circuitBeaconImplHex)[0],
        expected: XLAYER.expectedImpls.circuitBeacon,
      },
      {
        name: 'TransistorBeacon',
        proxy: c.transistorBeacon,
        liveImpl: decodeResult(['address'], transistorBeaconImplHex)[0],
        expected: XLAYER.expectedImpls.transistorBeacon,
      },
      {
        name: 'SiteRegistry DeWEB (ERC-1967)',
        proxy: c.siteRegistry,
        liveImpl: addrOf(registrySlot),
        expected: XLAYER.expectedImpls.siteRegistry,
      },
      {
        name: 'DomainBinding (ERC-1967)',
        proxy: c.domainBinding,
        liveImpl: addrOf(bindingSlot),
        expected: XLAYER.expectedImpls.domainBinding,
      },
    ].map((item) => ({
      ...item,
      verified: item.expected.includes(item.liveImpl.toLowerCase()),
    }));

    // Multi-operator consensus check against independent operator (dRPC)
    const operators = [
      { operator: this.rpcs[0].operator, url: primaryUrl, ok: true, blockNumber, cpuCount },
    ];
    let dualOperatorConsensus = false;
    if (secondaryUrl) {
      try {
        const [secBlockHex, secCpuHex] = await Promise.all([
          this.rpcRequest(secondaryUrl, 'eth_blockNumber'),
          this.ethCall(c.factory, SELECTORS.cpuCount, 'latest', secondaryUrl),
        ]);
        const secBlock = Number(BigInt(secBlockHex));
        const secCpu = Number(BigInt(secCpuHex));
        operators.push({
          operator: this.rpcs[1].operator,
          url: secondaryUrl,
          ok: true,
          blockNumber: secBlock,
          cpuCount: secCpu,
        });
        dualOperatorConsensus = secCpu === cpuCount && Math.abs(secBlock - blockNumber) <= 100;
      } catch (err) {
        operators.push({
          operator: this.rpcs[1].operator,
          url: secondaryUrl,
          ok: false,
          error: err.message,
        });
      }
    }

    return {
      network: XLAYER.name,
      chainId,
      area: XLAYER.area,
      blockNumber,
      cpuCount,
      allSealsVerified: checks.every((x) => x.verified),
      dualOperatorConsensus,
      operators,
      contracts: c,
      sealChecks: checks,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Fetch live metadata for featured or indexed X Layer TapeOut processors.
   */
  async getProcessors(indices = null) {
    const cpuCountHex = await this.ethCall(XLAYER.contracts.factory, SELECTORS.cpuCount);
    const totalCpus = Number(BigInt(cpuCountHex));

    const targetIndices =
      indices && indices.length > 0
        ? indices.filter((i) => Number.isInteger(i) && i >= 0 && i < totalCpus)
        : FEATURED_CPUS.map((f) => f.index).filter((i) => i < totalCpus);

    const addrCalls = targetIndices.map((idx) => ({
      to: XLAYER.contracts.factory,
      data: encodeCall(SELECTORS.cpuAt, ['uint256'], [idx]),
    }));
    const addrHexes = await this.batchEthCalls(addrCalls);
    const addresses = addrHexes.map((h) => (h ? decodeResult(['address'], h)[0] : null));

    const metaCalls = [];
    for (const addr of addresses) {
      if (!addr) continue;
      metaCalls.push({ to: addr, data: SELECTORS.name });
      metaCalls.push({ to: addr, data: SELECTORS.nextId });
    }
    const metaHexes = await this.batchEthCalls(metaCalls);

    const featuredByIdx = new Map(FEATURED_CPUS.map((f) => [f.index, f]));
    const processors = [];
    let mIdx = 0;
    for (let i = 0; i < targetIndices.length; i++) {
      const addr = addresses[i];
      if (!addr) continue;
      const nameHex = metaHexes[mIdx++];
      const nextIdHex = metaHexes[mIdx++];
      const name = nameHex ? decodeResult(['string'], nameHex)[0] : `CPU #${targetIndices[i]}`;
      const nextId = nextIdHex ? Number(BigInt(nextIdHex)) : 1;
      const feat = featuredByIdx.get(targetIndices[i]);
      const item = {
        index: targetIndices[i],
        address: addr,
        name,
        circuitCount: Math.max(0, nextId - 1),
        category: feat?.category || 'X Layer Processor',
        tapePrefix: `*.2.${targetIndices[i]}.tape`,
      };
      this._cpuCache.set(targetIndices[i], item);
      processors.push(item);
    }

    return { totalCpus, processors };
  }

  async resolveCpuAddress(cpuOrIndex) {
    const str = String(cpuOrIndex).trim();
    if (/^0x[0-9a-fA-F]{40}$/.test(str)) {
      return normalizeAddress(str);
    }
    if (/^\d+$/.test(str)) {
      const idx = Number(str);
      if (this._cpuCache.has(idx)) return this._cpuCache.get(idx).address;
      const hex = await this.ethCall(
        XLAYER.contracts.factory,
        encodeCall(SELECTORS.cpuAt, ['uint256'], [idx])
      );
      return decodeResult(['address'], hex)[0];
    }
    throw new Error(`Invalid processor identifier "${cpuOrIndex}" (use 0x address or numeric index)`);
  }

  /**
   * Recursively fetch a circuit and all its REF sub-circuits from X Layer Mainnet.
   */
  async fetchCircuitBundle(cpuOrIndex, circuitId, options = {}) {
    const cpuAddress = await this.resolveCpuAddress(cpuOrIndex);
    const cid = BigInt(circuitId);
    if (cid < 1n) throw new Error('circuitId must be >= 1');

    const blockHex = options.blockTag ?? (await this.rpcCall('eth_blockNumber')).result;
    const blockNumber = typeof blockHex === 'string' && blockHex.startsWith('0x') ? Number(BigInt(blockHex)) : null;

    const rawStore = new Map();

    const fetchRaw = async (addr, idBig) => {
      const key = refKey(addr, idBig);
      if (rawStore.has(key)) return rawStore.get(key);

      const [infoHex, nlHex] = await Promise.all([
        this.ethCall(addr, encodeCall(SELECTORS.circuitInfo, ['uint256'], [idBig])),
        this.ethCall(addr, encodeCall(SELECTORS.netlist, ['uint256'], [idBig])),
      ]);
      const [nIn, nOut, nState, gateCount] = decodeResult(
        ['uintNumber', 'uintNumber', 'uintNumber', 'uintNumber'],
        infoHex
      );
      const netlistBytes = decodeResult(['bytes'], nlHex)[0];
      const entry = { cpu: addr, cid: idBig.toString(), nIn, nOut, nState, gateCount, netlistBytes };
      rawStore.set(key, entry);

      // Recursively fetch any REF targets
      const elements = decodeNetlist(netlistBytes, nIn);
      for (const el of elements) {
        if (el.op === OP.REF) {
          await fetchRaw(el.cpu, BigInt(el.cid));
        }
      }
      return entry;
    };

    const rootRaw = await fetchRaw(cpuAddress, cid);

    const resolveSync = (addr, idBig, depth, visiting) => {
      const entry = rawStore.get(refKey(addr, idBig));
      if (!entry) return null;
      return loadCircuit(entry.netlistBytes, entry.nIn, entry.nOut, {
        resolve: resolveSync,
        _depth: depth,
        _visiting: visiting,
      });
    };

    const circuit = loadCircuit(rootRaw.netlistBytes, rootRaw.nIn, rootRaw.nOut, {
      resolve: resolveSync,
    });

    // Round-trip canonical re-encoding check
    const reEncoded = encodeNetlist(circuit.elements);
    const roundTripExact =
      reEncoded.length === rootRaw.netlistBytes.length &&
      reEncoded.every((b, idx) => b === rootRaw.netlistBytes[idx]);

    // Fetch processor name, owner, and ERC-6551 DeWEB container status
    const [cpuNameHex, ownerHex, accountHex, openedHex] = await this.batchEthCalls([
      { to: cpuAddress, data: SELECTORS.name },
      { to: cpuAddress, data: encodeCall(SELECTORS.ownerOf, ['uint256'], [cid]) },
      { to: XLAYER.contracts.opener, data: encodeCall(SELECTORS.accountOf, ['address', 'uint256'], [cpuAddress, cid]) },
      { to: XLAYER.contracts.opener, data: encodeCall(SELECTORS.isOpened, ['address', 'uint256'], [cpuAddress, cid]) },
    ]);

    const cpuName = cpuNameHex ? decodeResult(['string'], cpuNameHex)[0] : cpuAddress;
    const owner = ownerHex ? decodeResult(['address'], ownerHex)[0] : null;
    const container = accountHex ? decodeResult(['address'], accountHex)[0] : null;
    const isOpened = openedHex ? decodeResult(['bool'], openedHex)[0] : false;

    let sitePathCount = 0;
    if (isOpened && container) {
      try {
        const pcHex = await this.ethCall(
          XLAYER.contracts.siteRegistry,
          encodeCall(SELECTORS.pathCount, ['address'], [container])
        );
        sitePathCount = Number(BigInt(pcHex));
      } catch {
        sitePathCount = 0;
      }
    }

    const analysis = analyzeCircuit(circuit, rootRaw.netlistBytes.length);
    const zeroBeat = beatCircuit(
      circuit,
      new Array(circuit.nState).fill(0),
      new Array(circuit.nIn).fill(0)
    );
    const schematic = buildSchematicGraph(circuit, {
      signals: zeroBeat.signals,
      maxElements: options.maxSchematicElements ?? 120,
    });

    const netlistSha256 =
      '0x' + crypto.createHash('sha256').update(rootRaw.netlistBytes).digest('hex');

    return {
      network: XLAYER.name,
      chainId: XLAYER.chainId,
      blockNumber,
      cpuAddress,
      cpuName,
      circuitId: cid.toString(),
      owner,
      container,
      isOpened,
      sitePathCount,
      netlistSha256,
      netlistHex: bytesToHex(rootRaw.netlistBytes),
      roundTripExact,
      onChainInfo: {
        nIn: rootRaw.nIn,
        nOut: rootRaw.nOut,
        nState: rootRaw.nState,
        gateCount: rootRaw.gateCount,
      },
      metadataMatch: {
        nStateMatches: circuit.nState === rootRaw.nState,
        gateCountMatches: circuit.nGates === rootRaw.gateCount,
      },
      analysis,
      schematic,
      circuit,
    };
  }

  /**
   * Call live X Layer processor.eval(id, inputs) via eth_call.
   */
  async callOnChainEval(cpuAddress, circuitId, inputBytes) {
    const data = encodeCall(SELECTORS.eval, ['uint256', 'bytes'], [BigInt(circuitId), inputBytes]);
    const resHex = await this.ethCall(cpuAddress, data);
    return decodeResult(['bytes'], resHex)[0];
  }

  /**
   * Call live X Layer processor.step(id, state, inputs) via eth_call.
   */
  async callOnChainStep(cpuAddress, circuitId, stateBytes, inputBytes) {
    const data = encodeCall(
      SELECTORS.step,
      ['uint256', 'bytes', 'bytes'],
      [BigInt(circuitId), stateBytes, inputBytes]
    );
    const resHex = await this.ethCall(cpuAddress, data);
    const [newState, outputs] = decodeResult(['bytes', 'bytes'], resHex);
    return { newState, outputs };
  }

  /**
   * Live X Layer TAP-02 Bit-for-Bit On-Chain Parity Certifier.
   * Executes deterministic edge-case + PRNG test vectors against BOTH
   * live X Layer Mainnet contracts and our local TAP-02 VM, returning a
   * structured verification certificate.
   */
  async certifyCircuitParity(cpuOrIndex, circuitId, vectorCount = 8) {
    const count = Math.max(1, Math.min(24, Number(vectorCount) || 8));
    const bundle = await this.fetchCircuitBundle(cpuOrIndex, circuitId);
    const { circuit, cpuAddress } = bundle;
    const cid = BigInt(circuitId);

    const inByteLen = Math.ceil(circuit.nIn / 8);
    const stByteLen = Math.ceil(circuit.nState / 8);

    // Build deterministic edge vectors (all-0, all-1, alternating) + seeded pseudo-random vectors
    const vectors = [];
    const seededByte = (seed, idx) => {
      const h = crypto.createHash('sha256').update(`${cpuAddress}:${cid}:${seed}:${idx}`).digest();
      return h[0];
    };

    for (let v = 0; v < count; v++) {
      const inBuf = new Uint8Array(inByteLen);
      const stBuf = new Uint8Array(stByteLen);
      if (v === 0) {
        // all zeros
      } else if (v === 1) {
        inBuf.fill(0xff);
        stBuf.fill(0xff);
      } else if (v === 2) {
        inBuf.fill(0xaa);
        stBuf.fill(0x55);
      } else {
        for (let i = 0; i < inByteLen; i++) inBuf[i] = seededByte(`in-${v}`, i);
        for (let i = 0; i < stByteLen; i++) stBuf[i] = seededByte(`st-${v}`, i);
      }
      // Mask canonical unused high bits cleanly
      const canonicalIn = packBits(unpackBits(inBuf, circuit.nIn));
      const canonicalSt = packBits(unpackBits(stBuf, circuit.nState));
      vectors.push({ inputBytes: canonicalIn, stateBytes: canonicalSt });
    }

    const stepResults = [];
    const evalResults = [];
    let allPassed = bundle.roundTripExact && bundle.metadataMatch.nStateMatches && bundle.metadataMatch.gateCountMatches;

    for (let i = 0; i < vectors.length; i++) {
      const { inputBytes, stateBytes } = vectors[i];
      const localStep = stepBytes(circuit, stateBytes, inputBytes);
      const chainStep = await this.callOnChainStep(cpuAddress, cid, stateBytes, inputBytes);

      const newStateMatch = bytesToHex(localStep.newState) === bytesToHex(chainStep.newState);
      const outputsMatch = bytesToHex(localStep.outputs) === bytesToHex(chainStep.outputs);
      const match = newStateMatch && outputsMatch;
      if (!match) allPassed = false;

      stepResults.push({
        vectorIndex: i,
        stateHex: bytesToHex(stateBytes),
        inputHex: bytesToHex(inputBytes),
        localNewStateHex: bytesToHex(localStep.newState),
        chainNewStateHex: bytesToHex(chainStep.newState),
        localOutputsHex: bytesToHex(localStep.outputs),
        chainOutputsHex: bytesToHex(chainStep.outputs),
        match,
      });

      // For combinational circuits (nState === 0), also verify eval() matches bit-for-bit!
      if (circuit.nState === 0 && i < Math.min(4, vectors.length)) {
        const localEval = evalBytes(circuit, inputBytes);
        const chainEval = await this.callOnChainEval(cpuAddress, cid, inputBytes);
        const evalMatch = bytesToHex(localEval) === bytesToHex(chainEval);
        if (!evalMatch) allPassed = false;
        evalResults.push({
          vectorIndex: i,
          inputHex: bytesToHex(inputBytes),
          localEvalHex: bytesToHex(localEval),
          chainEvalHex: bytesToHex(chainEval),
          match: evalMatch,
        });
      }
    }

    // For sequential circuits (nState > 0), verify eval() reverts with "has latch: use step"
    let latchEvalRevertVerified = null;
    if (circuit.nState > 0) {
      try {
        await this.callOnChainEval(cpuAddress, cid, new Uint8Array(inByteLen));
        latchEvalRevertVerified = false;
        allPassed = false;
      } catch (err) {
        latchEvalRevertVerified = /has latch|revert/i.test(err.message);
      }
    }

    const certificateCore = {
      schema: 'tapebench-xlayer-parity-cert/1',
      spec: 'TAP-02',
      network: XLAYER.name,
      chainId: XLAYER.chainId,
      blockNumber: bundle.blockNumber,
      circuitBeacon: XLAYER.contracts.circuitBeacon,
      circuitImplementation: XLAYER.contracts.circuitImpl,
      cpuAddress,
      cpuName: bundle.cpuName,
      circuitId: cid.toString(),
      netlistSha256: bundle.netlistSha256,
      roundTripExact: bundle.roundTripExact,
      metadataMatch: bundle.metadataMatch,
      analysis: bundle.analysis,
      vectorsTested: stepResults.length,
      stepMatches: stepResults.filter((r) => r.match).length,
      evalTested: evalResults.length,
      evalMatches: evalResults.filter((r) => r.match).length,
      latchEvalRevertVerified,
      passed: allPassed,
      certifiedAt: new Date().toISOString(),
    };

    const certificateDigest =
      '0x' + crypto.createHash('sha256').update(JSON.stringify(certificateCore)).digest('hex');

    return {
      ...certificateCore,
      certificateDigest,
      stepResults,
      evalResults,
    };
  }

  /**
   * Parse a TapeOut X Layer DeWEB locator:
   *  - Canonical name: "<circuitId>.2.<cpuIndex>.tape" or "tape://<circuitId>.2.<cpuIndex>.tape"
   *  - Raw container address: "0x..." (40 hex chars)
   */
  async resolveDewebTarget(targetInput) {
    const raw = String(targetInput ?? '')
      .trim()
      .replace(/^(?:web\+)?tape:\/\//i, '')
      .replace(/\/.*$/, '');

    if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
      return {
        input: raw,
        canonicalName: null,
        container: normalizeAddress(raw),
        cpuIndex: null,
        cpuAddress: null,
        circuitId: null,
      };
    }

    // X Layer area code 2: <id>.2.<cpuIndex>.tape
    const m = raw.match(/^(\d+)\.2\.(\d+)(?:\.tape)?$/i);
    if (!m) {
      throw new Error(
        `Invalid X Layer DeWEB target "${targetInput}". Use "<id>.2.<cpu>.tape" (e.g. "1.2.2.tape") or a 0x container address.`
      );
    }

    const circuitId = BigInt(m[1]);
    const cpuIndex = Number(m[2]);
    const cpuAddress = await this.resolveCpuAddress(cpuIndex);
    const [acctHex, openedHex, cpuNameHex] = await this.batchEthCalls([
      {
        to: XLAYER.contracts.opener,
        data: encodeCall(SELECTORS.accountOf, ['address', 'uint256'], [cpuAddress, circuitId]),
      },
      {
        to: XLAYER.contracts.opener,
        data: encodeCall(SELECTORS.isOpened, ['address', 'uint256'], [cpuAddress, circuitId]),
      },
      { to: cpuAddress, data: SELECTORS.name },
    ]);

    return {
      input: raw,
      canonicalName: `${circuitId}.2.${cpuIndex}.tape`,
      container: decodeResult(['address'], acctHex)[0],
      isOpened: decodeResult(['bool'], openedHex)[0],
      cpuIndex,
      cpuAddress,
      cpuName: cpuNameHex ? decodeResult(['string'], cpuNameHex)[0] : `CPU #${cpuIndex}`,
      circuitId: circuitId.toString(),
    };
  }

  /**
   * Inspect an X Layer DeWEB on-chain website:
   * Verifies ERC-1967 SiteRegistry/DomainBinding seals, lists all paths,
   * reads each file's bytes, verifies SHA-256 byte-for-byte against on-chain fileInfo,
   * and audits HTML purity (external third-party origin leaks).
   */
  async inspectDewebSite(targetInput, options = {}) {
    const resolved = await this.resolveDewebTarget(targetInput);
    const { container } = resolved;
    const registry = XLAYER.contracts.siteRegistry;
    const binding = XLAYER.contracts.domainBinding;

    const [pathCountHex, fallbackHex, liveHex, paidUntilHex, regSlot] = await Promise.all([
      this.ethCall(registry, encodeCall(SELECTORS.pathCount, ['address'], [container])),
      this.ethCall(registry, encodeCall(SELECTORS.fallbackPath, ['address'], [container])).catch(() => null),
      this.ethCall(binding, encodeCall(SELECTORS.isContainerLive, ['address'], [container])).catch(() => null),
      this.ethCall(binding, encodeCall(SELECTORS.containerPaidUntil, ['address'], [container])).catch(() => null),
      this.rpcCall('eth_getStorageAt', [registry, ERC1967_IMPL_SLOT, 'latest']),
    ]);

    const pathCount = Number(BigInt(pathCountHex));
    const fallbackPath = fallbackHex ? decodeResult(['string'], fallbackHex)[0] : '';
    const isContainerLive = liveHex ? decodeResult(['bool'], liveHex)[0] : false;
    const paidUntil = paidUntilHex ? Number(BigInt(paidUntilHex)) : 0;
    const registryImpl = '0x' + String(regSlot.result).slice(-40).toLowerCase();
    const registrySealVerified = XLAYER.expectedImpls.siteRegistry.includes(registryImpl);

    const maxPaths = Math.min(pathCount, options.maxFiles ?? 30);
    let paths = [];
    if (maxPaths > 0) {
      const rangeHex = await this.ethCall(
        registry,
        encodeCall(SELECTORS.pathsRange, ['address', 'uint256', 'uint256'], [container, 0, maxPaths])
      );
      paths = decodeResult(['string[]'], rangeHex)[0];
    }

    const files = [];
    let totalBytes = 0;
    let allHashesVerified = true;

    for (const filePath of paths) {
      const fiHex = await this.ethCall(
        registry,
        encodeCall(SELECTORS.fileInfo, ['address', 'string'], [container, filePath])
      );
      const [size, contentType, onChainSha256, updatedAt, chunks] = decodeResult(
        ['uintNumber', 'string', 'bytes32', 'uintNumber', 'uintNumber'],
        fiHex
      );

      let bytes;
      if (size <= CHUNK_READ_BYTES) {
        const rdHex = await this.ethCall(
          registry,
          encodeCall(SELECTORS.read, ['address', 'string'], [container, filePath])
        );
        bytes = decodeResult(['bytes'], rdHex)[0];
      } else {
        const parts = [];
        for (let off = 0; off < size; off += CHUNK_READ_BYTES) {
          const len = Math.min(CHUNK_READ_BYTES, size - off);
          const chunkHex = await this.ethCall(
            registry,
            encodeCall(
              SELECTORS.readRange,
              ['address', 'string', 'uint256', 'uint256'],
              [container, filePath, off, len]
            )
          );
          parts.push(decodeResult(['bytes'], chunkHex)[0]);
        }
        bytes = Buffer.concat(parts.map((p) => Buffer.from(p)));
      }

      const computedSha256 = '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
      const sha256Verified =
        computedSha256.toLowerCase() === onChainSha256.toLowerCase() && bytes.length === size;
      if (!sha256Verified) allHashesVerified = false;
      totalBytes += bytes.length;

      // Purity check: detect external https:// asset/script leaks in HTML/CSS/JS
      let externalLinks = [];
      const isText = /^(text\/|application\/(json|javascript|xml)|image\/svg)/i.test(contentType) ||
        /\.(html|htm|js|mjs|css|json|svg|txt|md)$/i.test(filePath);
      if (isText) {
        const txt = Buffer.from(bytes).toString('utf8');
        const matches = txt.match(/(?:src|href|url)\s*[=(]\s*["']?https?:\/\/[^"')\s>]+/gi) || [];
        externalLinks = [...new Set(matches)].slice(0, 10);
      }

      files.push({
        path: filePath,
        size,
        contentType,
        onChainSha256,
        computedSha256,
        sha256Verified,
        updatedAt,
        updatedAtIso: updatedAt > 0 ? new Date(updatedAt * 1000).toISOString() : null,
        chunks,
        isText,
        externalLinks,
        is100PctOnChainPure: externalLinks.length === 0,
        preview: isText ? Buffer.from(bytes).toString('utf8').slice(0, 400) : null,
      });
    }

    return {
      network: XLAYER.name,
      chainId: XLAYER.chainId,
      ...resolved,
      siteRegistry: registry,
      registryImpl,
      registrySealVerified,
      domainBinding: binding,
      isContainerLive,
      paidUntil,
      paidUntilIso: paidUntil > 0 ? new Date(paidUntil * 1000).toISOString() : null,
      fallbackPath,
      pathCount,
      totalBytes,
      allHashesVerified,
      site100PctPure: files.every((f) => f.is100PctOnChainPure),
      files,
    };
  }

  /**
   * Read and SHA-256 verify a single file from an X Layer DeWEB container.
   */
  async readDewebFile(targetInput, filePath) {
    const resolved = await this.resolveDewebTarget(targetInput);
    const registry = XLAYER.contracts.siteRegistry;
    const [fiHex, rdHex] = await Promise.all([
      this.ethCall(registry, encodeCall(SELECTORS.fileInfo, ['address', 'string'], [resolved.container, filePath])),
      this.ethCall(registry, encodeCall(SELECTORS.read, ['address', 'string'], [resolved.container, filePath])),
    ]);
    const [size, contentType, onChainSha256] = decodeResult(['uintNumber', 'string', 'bytes32', 'uintNumber', 'uintNumber'], fiHex);
    const bytes = decodeResult(['bytes'], rdHex)[0];
    const computedSha256 = '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
    if (computedSha256.toLowerCase() !== onChainSha256.toLowerCase() || bytes.length !== size) {
      throw new Error(`DeWEB integrity failure for "${filePath}": SHA-256 mismatch`);
    }
    return {
      container: resolved.container,
      path: filePath,
      contentType: contentType || 'application/octet-stream',
      sha256: computedSha256,
      size: bytes.length,
      bytes,
    };
  }
}
