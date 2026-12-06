/**
 * Live X Layer Mainnet (chainId 196) integration tests.
 * Performs strictly read-only JSON-RPC eth_call / eth_getStorageAt queries ($0 gas).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { XLayerClient } from '../src/xlayer.js';

const client = new XLayerClient();

test('Live X Layer Mainnet: ERC-1967 proxy & beacon seals match official TapeOut deployments', async () => {
  const seal = await client.checkNetworkSeal();
  assert.equal(seal.chainId, 196);
  assert.ok(seal.blockNumber > 70_000_000, `Unexpected block ${seal.blockNumber}`);
  assert.ok(seal.cpuCount >= 490, `Expected >= 490 live CPUs, got ${seal.cpuCount}`);
  assert.equal(seal.allSealsVerified, true, `Seal mismatch: ${JSON.stringify(seal.sealChecks)}`);
});

test('Live X Layer Mainnet: bit-for-bit TAP-02 parity on combinational, REF+LATCH sequential, and multi-pin circuits', async () => {
  const targets = [
    { cpu: '0', id: 1, expectSequential: false, label: 'OnlyTestXLayer #1' },
    { cpu: '1', id: 1, expectSequential: true, label: 'My4004 #1 (REF+LATCH)' },
    { cpu: '486', id: 1, expectSequential: false, label: 'Payguard #1 (16-in)' },
    { cpu: '491', id: 1, expectSequential: false, label: 'DECAP #1 (18-in, 196g)' },
  ];

  for (const t of targets) {
    const cert = await client.certifyCircuitParity(t.cpu, t.id, 4);
    assert.equal(cert.passed, true, `${t.label} failed parity check`);
    assert.equal(cert.roundTripExact, true, `${t.label} round-trip mismatch`);
    assert.equal(cert.metadataMatch.nStateMatches, true);
    assert.equal(cert.metadataMatch.gateCountMatches, true);
    assert.equal(cert.stepMatches, 4);
    assert.equal(cert.analysis.isSequential, t.expectSequential);
    if (t.expectSequential) {
      assert.equal(cert.latchEvalRevertVerified, true);
      assert.ok(cert.analysis.topRefs >= 1, 'Expected My4004 #1 to exercise recursive REF resolution');
    } else {
      assert.equal(cert.evalMatches, 4);
    }
  }
});

test('Live X Layer Mainnet: DeWEB site 1.2.2.tape resolves via ERC-6551 and passes byte-for-byte SHA-256 verification', async () => {
  const site = await client.inspectDewebSite('1.2.2.tape');
  assert.equal(site.canonicalName, '1.2.2.tape');
  assert.equal(site.container, '0xfe3218367d05c32654cf9b60c82c39c2bef448f2');
  assert.equal(site.registrySealVerified, true);
  assert.ok(site.pathCount >= 1);
  assert.equal(site.allHashesVerified, true);
  assert.ok(site.files.some((f) => f.path === 'index.html' && f.sha256Verified));
});
