import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytesToHex, hexToBytes } from '../src/abi.js';
import {
  IllFormedNetlistError,
  OP,
  analyzeCircuit,
  buildSchematicGraph,
  encodeNetlist,
  evalBytes,
  loadCircuit,
  packBits,
  refKey,
  stepBytes,
  unpackBits,
} from '../src/tap02.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = path.resolve(__dirname, '..', 'data', 'tap02-vectors.json');
const EXPECTED_SHA256 = '1a02f5cf991c130a22dc6cc6ee93d0f8fe0720afed081665fa8b8018aefd203b';

const rawText = fs.readFileSync(VECTORS_PATH, 'utf8');
const vectors = JSON.parse(rawText);

function makeResolver(refsList = []) {
  const map = new Map();
  for (const r of refsList) {
    map.set(refKey(r.cpu, r.id), r);
  }
  const resolve = (cpu, cid, depth, visiting) => {
    const entry = map.get(refKey(cpu, cid));
    if (!entry) return null;
    return loadCircuit(entry.netlist, entry.nIn, entry.nOut, {
      resolve,
      _depth: depth,
      _visiting: visiting,
    });
  };
  return resolve;
}

test('TAP-02 official vectors.json matches normative SHA-256 digest', () => {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const digest = crypto.createHash('sha256').update(normalized).digest('hex');
  assert.equal(digest, EXPECTED_SHA256);
  assert.equal(vectors.format, 'tap-netlist-vectors/1');
});

test('TAP-02 all valid reference vectors match truth tables, beats, and canonical round-trip', () => {
  assert.equal(vectors.valid.length, 5);
  for (const v of vectors.valid) {
    const resolve = makeResolver(v.refs);
    const circuit = loadCircuit(v.netlist, v.nIn, v.nOut, { resolve });
    assert.equal(circuit.nState, v.nState, `${v.name}: nState mismatch`);

    // Byte-for-byte decode -> encode round trip
    const reEncoded = bytesToHex(encodeNetlist(circuit.elements));
    assert.equal(reEncoded.toLowerCase(), v.netlist.toLowerCase(), `${v.name}: round-trip mismatch`);

    if (v.truthTable) {
      for (const row of v.truthTable) {
        const out = evalBytes(circuit, hexToBytes(row.inputs));
        assert.equal(
          bytesToHex(out).slice(2),
          row.outputs.toLowerCase(),
          `${v.name}: eval(${row.inputs})`
        );
        const st = stepBytes(circuit, new Uint8Array(0), hexToBytes(row.inputs));
        assert.equal(bytesToHex(st.outputs).slice(2), row.outputs.toLowerCase());
        assert.equal(st.newState.length, 0);
      }
    }

    if (v.beats) {
      assert.throws(() => evalBytes(circuit, new Uint8Array(1)), /has latch: use step/);
      for (let i = 0; i < v.beats.length; i++) {
        const b = v.beats[i];
        const res = stepBytes(circuit, hexToBytes(b.state), hexToBytes(b.inputs));
        assert.equal(
          bytesToHex(res.outputs).slice(2),
          b.outputs.toLowerCase(),
          `${v.name}: beat ${i} outputs`
        );
        assert.equal(
          bytesToHex(res.newState).slice(2),
          b.newState.toLowerCase(),
          `${v.name}: beat ${i} newState`
        );
      }
    }
  }
});

test('TAP-02 all ill-formed reference vectors are rejected', () => {
  assert.equal(vectors.illFormed.length, 8);
  for (const bad of vectors.illFormed) {
    const resolve = makeResolver(bad.refs);
    assert.throws(
      () => loadCircuit(bad.netlist, bad.nIn, bad.nOut, { resolve }),
      IllFormedNetlistError,
      `Expected ${bad.name} to throw IllFormedNetlistError`
    );
  }
});

test('TAP-02 §5 lenient bit packing edge cases match contract behavior', () => {
  const nandVec = vectors.valid.find((v) => v.name === vectors.packingEdgeCases.circuit);
  const circuit = loadCircuit(nandVec.netlist, nandVec.nIn, nandVec.nOut);
  for (const tc of vectors.packingEdgeCases.cases) {
    const res = evalBytes(circuit, hexToBytes(tc.inputs));
    assert.equal(
      bytesToHex(res).slice(2),
      tc.outputs.toLowerCase(),
      `packing case "${tc.case}" failed`
    );
  }

  // Round-trip pack/unpack across non-byte-aligned lengths
  const bits = [1, 0, 1, 1, 0, 0, 1, 0, 1, 1, 0];
  const packed = packBits(bits);
  assert.equal(packed.length, 2);
  assert.deepEqual(unpackBits(packed, bits.length), bits);
});

test('TAP-02 §7 resource limits reject excessive gate counts and cyclic REF chains', () => {
  const pop = vectors.valid.find((v) => v.name === 'popcount8_3151');
  assert.throws(
    () => loadCircuit(pop.netlist, pop.nIn, pop.nOut, { maxGates: 10 }),
    /exceeded bounds/
  );

  // Cyclic self-REF protection
  const selfRefBytes = encodeNetlist([
    {
      op: OP.REF,
      cpu: '0x00000000000000000000000000000000000000bb',
      cid: '1',
      ins: [2],
      nOut: 1,
    },
  ]);
  const cyclicResolve = (cpu, cid, depth, visiting) =>
    loadCircuit(selfRefBytes, 1, 1, { resolve: cyclicResolve, _depth: depth, _visiting: visiting });
  assert.throws(
    () => loadCircuit(selfRefBytes, 1, 1, { resolve: cyclicResolve }),
    /cyclic REF/
  );
});

test('Circuit analyzer and SVG schematic graph builder compute valid topology', () => {
  const refVec = vectors.valid.find((v) => v.name === 'ref_with_state');
  const circuit = loadCircuit(refVec.netlist, refVec.nIn, refVec.nOut, {
    resolve: makeResolver(refVec.refs),
  });
  const info = analyzeCircuit(circuit, hexToBytes(refVec.netlist).length);
  assert.equal(info.isSequential, true);
  assert.equal(info.topRefs, 1);
  assert.equal(info.refDependencies.length, 1);
  assert.ok(info.gasEstimate.estEvalGas > 0);
  assert.ok(info.gasEstimate.fitsSingleTx);

  const graph = buildSchematicGraph(circuit);
  assert.equal(graph.truncated, false);
  assert.ok(graph.nodes.some((n) => n.kind === 'REF'));
  assert.ok(graph.nodes.some((n) => n.kind === 'LATCH'));
  assert.ok(graph.nodes.some((n) => n.kind === 'OUTPUT'));
});
