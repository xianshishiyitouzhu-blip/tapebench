/**
 * TAP-02 Conforming Circuit Netlist Decoder, Encoder, Validator, Evaluator,
 * DAG/Gas Analyzer, and Schematic Graph Builder.
 *
 * Implements TAP-02 ("Circuit Netlist Format and Evaluation Semantics") byte-for-byte:
 *   - Opcodes: NAND (0x00), LATCH (0x01), REF (0x02)
 *   - §3 Well-formedness validation (signal bounds, forward-only except LATCH, REF arity)
 *   - §4 One-beat & multi-beat evaluation with contiguous REF state layout
 *   - §5 Lenient LSB-first bit unpacking / exact ceil(n/8) bit packing
 *   - §7 Bounded gate count & REF depth protection for untrusted netlists
 */

import { bytesToHex, hexToBytes } from './abi.js';
import { GAS_MODEL } from './constants.js';

export const OP = Object.freeze({
  NAND: 0x00,
  LATCH: 0x01,
  REF: 0x02,
});

export const OP_NAME = Object.freeze({
  [OP.NAND]: 'NAND',
  [OP.LATCH]: 'LATCH',
  [OP.REF]: 'REF',
});

export const MAX_SIGNALS = 1 << 24; // 16,777,216
export const MAX_PINS = 1 << 16;    // 65,536
export const MAX_GATES = 0xffffffff;

export class IllFormedNetlistError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IllFormedNetlistError';
  }
}

function readU24BE(buf, offset) {
  return (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2];
}

function writeU24BE(out, value) {
  out.push((value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function readU64BE(buf, offset) {
  let v = 0n;
  for (let i = 0; i < 8; i++) {
    v = (v << 8n) | BigInt(buf[offset + i]);
  }
  return v;
}

function writeU64BE(out, value) {
  const v = BigInt(value);
  for (let shift = 56n; shift >= 0n; shift -= 8n) {
    out.push(Number((v >> shift) & 0xffn));
  }
}

export function refKey(cpuAddress, cid) {
  return `${String(cpuAddress).toLowerCase()}:${BigInt(cid).toString()}`;
}

/**
 * §2 Decode binary netlist bytes into TAP-02 Element records.
 */
export function decodeNetlist(dataInput, nIn) {
  const data = dataInput instanceof Uint8Array ? dataInput : hexToBytes(dataInput);
  if (!Number.isInteger(nIn) || nIn < 0 || nIn > MAX_PINS) {
    throw new IllFormedNetlistError(`nIn out of range: ${nIn}`);
  }

  let p = 0;
  let nextSignal = 2 + nIn;
  const elements = [];

  const ensure = (k) => {
    if (p + k > data.length) {
      throw new IllFormedNetlistError(`truncated record at byte ${p} (need ${k} bytes)`);
    }
  };

  while (p < data.length) {
    ensure(1);
    const op = data[p++];
    if (op === OP.NAND) {
      ensure(6);
      const a = readU24BE(data, p);
      const b = readU24BE(data, p + 3);
      p += 6;
      elements.push({
        op: OP.NAND,
        ins: [a, b],
        nOut: 1,
        firstOut: nextSignal,
      });
      nextSignal += 1;
    } else if (op === OP.LATCH) {
      ensure(3);
      const d = readU24BE(data, p);
      p += 3;
      elements.push({
        op: OP.LATCH,
        ins: [d],
        nOut: 1,
        firstOut: nextSignal,
      });
      nextSignal += 1;
    } else if (op === OP.REF) {
      ensure(30);
      const cpu = bytesToHex(data.subarray(p, p + 20)).toLowerCase();
      p += 20;
      const cid = readU64BE(data, p);
      p += 8;
      const ni = data[p++];
      const no = data[p++];
      ensure(ni * 3);
      const ins = [];
      for (let i = 0; i < ni; i++) {
        ins.push(readU24BE(data, p));
        p += 3;
      }
      elements.push({
        op: OP.REF,
        ins,
        cpu,
        cid: cid.toString(),
        nOut: no,
        firstOut: nextSignal,
      });
      nextSignal += no;
    } else {
      throw new IllFormedNetlistError(
        `unknown opcode 0x${op.toString(16).padStart(2, '0')} at byte ${p - 1}`
      );
    }
  }

  return elements;
}

/**
 * §2 Encode TAP-02 Element records back to canonical binary bytes.
 */
export function encodeNetlist(elements) {
  const out = [];
  for (const el of elements) {
    out.push(el.op);
    if (el.op === OP.NAND) {
      if (el.ins.length !== 2) throw new IllFormedNetlistError('NAND requires 2 inputs');
      writeU24BE(out, el.ins[0]);
      writeU24BE(out, el.ins[1]);
    } else if (el.op === OP.LATCH) {
      if (el.ins.length !== 1) throw new IllFormedNetlistError('LATCH requires 1 input');
      writeU24BE(out, el.ins[0]);
    } else if (el.op === OP.REF) {
      const cpuBytes = hexToBytes(el.cpu);
      if (cpuBytes.length !== 20) throw new IllFormedNetlistError('REF cpu must be 20 bytes');
      for (const b of cpuBytes) out.push(b);
      writeU64BE(out, BigInt(el.cid));
      out.push(el.ins.length & 0xff, el.nOut & 0xff);
      for (const s of el.ins) writeU24BE(out, s);
    } else {
      throw new IllFormedNetlistError(`unknown opcode ${el.op}`);
    }
  }
  return new Uint8Array(out);
}

/**
 * §3 Load, decode, and validate well-formedness of a TAP-02 circuit.
 * Enforces §7 bounded gate count and REF depth limits.
 */
export function loadCircuit(dataInput, nIn, nOut, options = {}) {
  const {
    resolve = null,
    maxGates = 250_000,
    maxRefDepth = 32,
    _depth = 0,
    _visiting = new Set(),
  } = options;

  if (_depth > maxRefDepth) {
    throw new IllFormedNetlistError(`REF nesting depth exceeded limit (${maxRefDepth})`);
  }
  if (!Number.isInteger(nIn) || nIn < 0 || nIn > MAX_PINS) {
    throw new IllFormedNetlistError(`nIn out of range: ${nIn}`);
  }
  if (!Number.isInteger(nOut) || nOut < 1 || nOut > MAX_PINS) {
    throw new IllFormedNetlistError(`nOut out of range: ${nOut}`);
  }

  const elements = decodeNetlist(dataInput, nIn);
  const producedSignals = elements.reduce((acc, el) => acc + el.nOut, 0);
  const nSignals = 2 + nIn + producedSignals;

  if (nSignals > MAX_SIGNALS) {
    throw new IllFormedNetlistError(`more than 2^24 signals (${nSignals})`);
  }
  if (producedSignals < nOut) {
    throw new IllFormedNetlistError(
      `too few produced signals (${producedSignals}) for nOut (${nOut})`
    );
  }

  const subs = new Map();
  const stateBase = [];
  let nState = 0;
  let totalGates = 0;
  let topNands = 0;
  let topLatches = 0;
  let topRefs = 0;

  for (const el of elements) {
    const limit = el.op === OP.LATCH ? nSignals : el.firstOut;
    for (const s of el.ins) {
      if (!Number.isInteger(s) || s < 0 || s >= limit) {
        throw new IllFormedNetlistError(
          `signal ${s} referenced by ${OP_NAME[el.op]} at ${el.firstOut} is not available (limit ${limit})`
        );
      }
    }

    stateBase.push(nState);

    if (el.op === OP.NAND) {
      topNands += 1;
      totalGates += 1;
    } else if (el.op === OP.LATCH) {
      topLatches += 1;
      totalGates += 1;
      nState += 1;
    } else if (el.op === OP.REF) {
      topRefs += 1;
      if (typeof resolve !== 'function') {
        throw new IllFormedNetlistError('REF without a resolver');
      }
      const key = refKey(el.cpu, el.cid);
      if (_visiting.has(key)) {
        throw new IllFormedNetlistError(`cyclic REF detected at ${key}`);
      }
      let sub = subs.get(key);
      if (!sub) {
        _visiting.add(key);
        try {
          sub = resolve(el.cpu, BigInt(el.cid), _depth + 1, _visiting);
        } finally {
          _visiting.delete(key);
        }
        if (!sub) {
          throw new IllFormedNetlistError(`REF target ${key} not found on registered processor`);
        }
        subs.set(key, sub);
      }
      if (sub.nIn !== el.ins.length || sub.nOut !== el.nOut) {
        throw new IllFormedNetlistError(
          `REF arity mismatch for ${key}: expected (${sub.nIn}, ${sub.nOut}), got (${el.ins.length}, ${el.nOut})`
        );
      }
      if (sub.nState > MAX_SIGNALS) {
        throw new IllFormedNetlistError('REF sub-circuit state overflow');
      }
      nState += sub.nState;
      totalGates += sub.nGates;
    }

    if (nState > MAX_SIGNALS || totalGates > MAX_GATES || totalGates > maxGates) {
      throw new IllFormedNetlistError(
        `circuit size exceeded bounds (nGates=${totalGates}, maxGates=${maxGates}, nState=${nState})`
      );
    }
  }

  return {
    nIn,
    nOut,
    elements,
    nSignals,
    nState,
    nGates: totalGates,
    topNands,
    topLatches,
    topRefs,
    stateBase,
    subs,
  };
}

/**
 * §5 Pack bit array (0/1) LSB-first into exactly ceil(bits.length / 8) bytes.
 */
export function packBits(bits) {
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) {
      out[i >> 3] |= 1 << (i & 7);
    }
  }
  return out;
}

/**
 * §5 Leniently unpack LSB-first bit vector of length n.
 * Missing trailing bytes read as 0; extra bits/bytes are ignored.
 */
export function unpackBits(dataInput, n) {
  const data = dataInput instanceof Uint8Array ? dataInput : hexToBytes(dataInput);
  const bits = new Array(n);
  for (let i = 0; i < n; i++) {
    const byteIdx = i >> 3;
    bits[i] = byteIdx < data.length ? (data[byteIdx] >> (i & 7)) & 1 : 0;
  }
  return bits;
}

/**
 * §4 Evaluate one beat of a loaded TAP-02 circuit.
 * Returns { newState, outputs, signals } where signals contains every wire's bit value.
 */
export function beatCircuit(circuit, stateBits, inputBits) {
  if (stateBits.length !== circuit.nState) {
    throw new Error(`state length mismatch: expected ${circuit.nState}, got ${stateBits.length}`);
  }
  if (inputBits.length !== circuit.nIn) {
    throw new Error(`input length mismatch: expected ${circuit.nIn}, got ${inputBits.length}`);
  }

  const signals = new Array(circuit.nSignals);
  signals[0] = 0;
  signals[1] = 1;
  for (let i = 0; i < circuit.nIn; i++) {
    signals[2 + i] = inputBits[i] ? 1 : 0;
  }

  const newState = stateBits.map((b) => (b ? 1 : 0));

  for (let idx = 0; idx < circuit.elements.length; idx++) {
    const el = circuit.elements[idx];
    const base = circuit.stateBase[idx];

    if (el.op === OP.NAND) {
      signals[el.firstOut] = 1 - (signals[el.ins[0]] & signals[el.ins[1]]);
    } else if (el.op === OP.LATCH) {
      signals[el.firstOut] = stateBits[base] ? 1 : 0;
    } else {
      const sub = circuit.subs.get(refKey(el.cpu, el.cid));
      const subState = stateBits.slice(base, base + sub.nState);
      const subInputs = el.ins.map((s) => signals[s]);
      const res = beatCircuit(sub, subState, subInputs);
      for (let k = 0; k < sub.nState; k++) {
        newState[base + k] = res.newState[k];
      }
      for (let k = 0; k < res.outputs.length; k++) {
        signals[el.firstOut + k] = res.outputs[k];
      }
    }
  }

  // Update LATCH next-state after all combinational signals settle
  for (let idx = 0; idx < circuit.elements.length; idx++) {
    const el = circuit.elements[idx];
    if (el.op === OP.LATCH) {
      newState[circuit.stateBase[idx]] = signals[el.ins[0]];
    }
  }

  const outputs = signals.slice(circuit.nSignals - circuit.nOut);
  return { newState, outputs, signals };
}

/**
 * Convenience byte-level eval() matching on-chain processor.eval(id, inputs).
 */
export function evalBytes(circuit, inputBytes) {
  if (circuit.nState > 0) {
    throw new Error('has latch: use step');
  }
  const inputs = unpackBits(inputBytes, circuit.nIn);
  const { outputs } = beatCircuit(circuit, [], inputs);
  return packBits(outputs);
}

/**
 * Convenience byte-level step() matching on-chain processor.step(id, state, inputs).
 */
export function stepBytes(circuit, stateBytes, inputBytes) {
  const state = unpackBits(stateBytes, circuit.nState);
  const inputs = unpackBits(inputBytes, circuit.nIn);
  const { newState, outputs } = beatCircuit(circuit, state, inputs);
  return {
    newState: packBits(newState),
    outputs: packBits(outputs),
  };
}

/**
 * Analyze circuit combinational depth, REF dependency closure, transistor burn,
 * and estimated X Layer on-chain eval() / SSTORE2 tapeout() gas costs.
 */
export function analyzeCircuit(circuit, netlistByteLength) {
  const depths = new Int32Array(circuit.nSignals);
  let maxDepth = 0;

  for (const el of circuit.elements) {
    if (el.op === OP.LATCH) {
      depths[el.firstOut] = 0;
    } else {
      let d = 0;
      for (const s of el.ins) {
        if (depths[s] > d) d = depths[s];
      }
      const nextD = d + 1;
      for (let k = 0; k < el.nOut; k++) {
        depths[el.firstOut + k] = nextD;
      }
      if (nextD > maxDepth) maxDepth = nextD;
    }
  }

  const refDependencies = [];
  for (const [key, sub] of circuit.subs.entries()) {
    const [cpu, cid] = key.split(':');
    refDependencies.push({
      cpu,
      cid,
      nIn: sub.nIn,
      nOut: sub.nOut,
      nState: sub.nState,
      nGates: sub.nGates,
    });
  }

  const topTransistorsBurned = circuit.topNands + circuit.topLatches;
  const estEvalGas =
    GAS_MODEL.baseEvalGas +
    circuit.nGates * GAS_MODEL.gasPerGate +
    circuit.nState * GAS_MODEL.gasPerLatch +
    circuit.topRefs * GAS_MODEL.gasPerRefFrame;

  const sstore2Chunks = Math.max(1, Math.ceil(netlistByteLength / GAS_MODEL.sstore2ChunkBytes));
  const estTapeoutGas =
    65_000 +
    sstore2Chunks * GAS_MODEL.sstore2ChunkOverhead +
    netlistByteLength * GAS_MODEL.sstore2GasPerByte;

  return {
    nIn: circuit.nIn,
    nOut: circuit.nOut,
    nState: circuit.nState,
    nGates: circuit.nGates,
    nSignals: circuit.nSignals,
    topNands: circuit.topNands,
    topLatches: circuit.topLatches,
    topRefs: circuit.topRefs,
    transistorBurn: topTransistorsBurned,
    netlistBytes: netlistByteLength,
    sstore2Chunks,
    combinationalDepth: maxDepth,
    isSequential: circuit.nState > 0,
    refDependencies,
    gasEstimate: {
      estEvalGas,
      estTapeoutGas,
      fitsSingleTx: estEvalGas < GAS_MODEL.xlayerBlockGasLimit,
      blockUtilizationPct: Number(((estEvalGas / GAS_MODEL.xlayerBlockGasLimit) * 100).toFixed(2)),
    },
  };
}

/**
 * Build a layered schematic graph (nodes + edges) suitable for interactive SVG rendering.
 * Caps visible nodes for huge circuits (e.g. 2,017-gate LawChip) while preserving topology summary.
 */
export function buildSchematicGraph(circuit, options = {}) {
  const maxRenderElements = options.maxElements ?? 120;
  const activeSignals = options.signals ?? null;
  const truncated = circuit.elements.length > maxRenderElements;
  const sliceCount = Math.min(circuit.elements.length, maxRenderElements);

  const nodes = [];
  const edges = [];
  const signalLayer = new Map();
  signalLayer.set(0, 0);
  signalLayer.set(1, 0);

  // Constant nodes if referenced
  const referenced = new Set();
  for (let i = 0; i < sliceCount; i++) {
    for (const s of circuit.elements[i].ins) referenced.add(s);
  }

  if (referenced.has(0)) {
    nodes.push({ id: 'sig-0', signal: 0, kind: 'CONST', label: '0', layer: 0, value: 0 });
  }
  if (referenced.has(1)) {
    nodes.push({ id: 'sig-1', signal: 1, kind: 'CONST', label: '1', layer: 0, value: 1 });
  }

  for (let i = 0; i < circuit.nIn; i++) {
    const sig = 2 + i;
    signalLayer.set(sig, 0);
    nodes.push({
      id: `sig-${sig}`,
      signal: sig,
      kind: 'INPUT',
      label: `IN[${i}]`,
      layer: 0,
      value: activeSignals ? activeSignals[sig] : null,
    });
  }

  const outputStart = circuit.nSignals - circuit.nOut;
  const nodeBySignal = new Map();
  for (const n of nodes) nodeBySignal.set(n.signal, n.id);

  let maxLayer = 1;
  for (let i = 0; i < sliceCount; i++) {
    const el = circuit.elements[i];
    let layer = 1;
    if (el.op === OP.LATCH) {
      layer = 1;
    } else {
      for (const s of el.ins) {
        const sl = signalLayer.get(s) ?? 0;
        if (sl + 1 > layer) layer = sl + 1;
      }
    }
    if (layer > maxLayer) maxLayer = layer;
    const nodeId = `el-${i}`;
    const isOutput = el.firstOut + el.nOut - 1 >= outputStart;
    const label =
      el.op === OP.NAND
        ? `NAND #${el.firstOut}`
        : el.op === OP.LATCH
          ? `LATCH #${el.firstOut}`
          : `REF #${el.cid} (${el.ins.length}→${el.nOut})`;

    nodes.push({
      id: nodeId,
      elementIndex: i,
      signal: el.firstOut,
      nOut: el.nOut,
      kind: OP_NAME[el.op],
      label,
      layer,
      isOutput,
      value: activeSignals ? activeSignals[el.firstOut] : null,
    });

    for (let k = 0; k < el.nOut; k++) {
      signalLayer.set(el.firstOut + k, layer);
      nodeBySignal.set(el.firstOut + k, nodeId);
    }
  }

  // Wire edges (including forward feedback edges for LATCH)
  for (let i = 0; i < sliceCount; i++) {
    const el = circuit.elements[i];
    const targetId = `el-${i}`;
    for (let pinIdx = 0; pinIdx < el.ins.length; pinIdx++) {
      const s = el.ins[pinIdx];
      const sourceId = nodeBySignal.get(s);
      if (sourceId) {
        edges.push({
          from: sourceId,
          to: targetId,
          signal: s,
          pin: pinIdx,
          isFeedback: el.op === OP.LATCH && s >= el.firstOut,
          value: activeSignals ? activeSignals[s] : null,
        });
      }
    }
  }

  // Output terminal badges
  for (let k = 0; k < circuit.nOut; k++) {
    const sig = outputStart + k;
    const src = nodeBySignal.get(sig);
    if (src) {
      const outId = `out-${k}`;
      nodes.push({
        id: outId,
        signal: sig,
        kind: 'OUTPUT',
        label: `OUT[${k}]`,
        layer: maxLayer + 1,
        value: activeSignals ? activeSignals[sig] : null,
      });
      edges.push({
        from: src,
        to: outId,
        signal: sig,
        pin: 0,
        isFeedback: false,
        value: activeSignals ? activeSignals[sig] : null,
      });
    }
  }

  return {
    truncated,
    renderedElements: sliceCount,
    totalElements: circuit.elements.length,
    maxLayer: maxLayer + 1,
    nodes,
    edges,
  };
}
