import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeResult } from '../src/abi.js';
import { CIRCUIT_TEMPLATES, compileTapeHDL } from '../src/compiler.js';
import { SELECTORS } from '../src/constants.js';
import { beatCircuit, loadCircuit } from '../src/tap02.js';

test('All 6 TapeHDL templates compile, optimize gates, and pass exhaustive equivalence proofs', () => {
  assert.equal(CIRCUIT_TEMPLATES.length, 6);

  for (const tpl of CIRCUIT_TEMPLATES) {
    const res = compileTapeHDL(tpl.source, { optimize: true });
    assert.equal(
      res.equivalenceProof.proved,
      true,
      `Template ${tpl.id} failed exhaustive equivalence proof`
    );
    assert.equal(res.equivalenceProof.mismatches, 0);
    assert.equal(res.optimization.baselineProved, true);
    assert.ok(
      res.optimization.optimizedGates <= res.optimization.baselineGates,
      `Template ${tpl.id}: optimized (${res.optimization.optimizedGates}) > baseline (${res.optimization.baselineGates})`
    );
    assert.ok(res.tapeoutCalldata.startsWith(SELECTORS.tapeout));

    // Verify tapeout(bytes,uint32,uint32) ABI calldata decodes cleanly
    const [decodedBytes, decodedIn, decodedOut] = decodeResult(
      ['bytes', 'uintNumber', 'uintNumber'],
      '0x' + res.tapeoutCalldata.slice(10)
    );
    assert.equal(decodedIn, res.analysis.nIn);
    assert.equal(decodedOut, res.analysis.nOut);
    assert.equal(decodedBytes.length, res.netlistBytes);

    // Reload compiled bytes independently via TAP-02 validator
    const reloaded = loadCircuit(decodedBytes, decodedIn, decodedOut);
    assert.equal(reloaded.nGates, res.analysis.nGates);
    assert.equal(reloaded.nState, res.analysis.nState);
  }
});

test('Gate optimizer achieves substantial Transistor savings on 2-bit full adder & DeFi guard', () => {
  const adder = CIRCUIT_TEMPLATES.find((t) => t.id === 'full-adder-2bit');
  const adderRes = compileTapeHDL(adder.source, { optimize: true });
  assert.ok(
    adderRes.optimization.gatesSaved >= 10,
    `Expected >= 10 gates saved on full-adder-2bit, got ${adderRes.optimization.gatesSaved}`
  );
  assert.ok(adderRes.optimization.gateReductionPct >= 25);

  const guard = CIRCUIT_TEMPLATES.find((t) => t.id === 'defi-withdrawal-guard');
  const guardRes = compileTapeHDL(guard.source, { optimize: true });
  assert.ok(guardRes.optimization.gatesSaved > 0);
  assert.equal(guardRes.equivalenceProof.vectorsChecked, 32);
});

test('Sequential 2-bit counter template steps cleanly 0 -> 1 -> 2 -> 3 -> 0 with wrap & reset', () => {
  const counterTpl = CIRCUIT_TEMPLATES.find((t) => t.id === 'toggle-counter-2bit');
  const res = compileTapeHDL(counterTpl.source, { optimize: true });
  assert.equal(res.analysis.nState, 2);

  let st = [0, 0];
  const seen = [];
  for (let beat = 0; beat < 5; beat++) {
    const step = beatCircuit(res.circuit, st, [1, 0]); // en=1, rst=0
    const val = step.outputs[0] + step.outputs[1] * 2;
    seen.push({ val, wrap: step.outputs[2] });
    st = step.newState;
  }
  assert.deepEqual(seen, [
    { val: 0, wrap: 0 },
    { val: 1, wrap: 0 },
    { val: 2, wrap: 0 },
    { val: 3, wrap: 1 },
    { val: 0, wrap: 0 },
  ]);

  // Assert synchronous reset clears state to [0, 0]
  const rstStep = beatCircuit(res.circuit, [1, 1], [1, 1]); // en=1, rst=1
  assert.deepEqual(rstStep.newState, [0, 0]);
  assert.equal(rstStep.outputs[2], 0);
});

test('Compiler handles ternary MUX, constants, direct input passthrough, and double-negation', () => {
  const src = `
    inputs: sel, a, b
    outputs:
      mux_out = sel ? a : b
      double_not = ~~a
      const_zero = a & ~a
      const_one = b | ~b
      implies_out = a -> b
  `;
  const res = compileTapeHDL(src, { optimize: true });
  assert.equal(res.equivalenceProof.proved, true);
  assert.equal(res.equivalenceProof.vectorsChecked, 8);
  assert.equal(res.analysis.nOut, 5);
});

test('Compiler rejects syntax errors and undeclared signals cleanly', () => {
  assert.throws(() => compileTapeHDL('inputs: a\noutputs:\n  y = a & missing_sig'), /Undeclared/);
  assert.throws(() => compileTapeHDL('inputs: a'), /at least 1 output/);
  assert.throws(() => compileTapeHDL('inputs: a, a\noutputs:\n  y = a'), /duplicate input/);
});
