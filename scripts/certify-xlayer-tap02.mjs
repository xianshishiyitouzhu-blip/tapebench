/**
 * Live X Layer Mainnet TAP-02 Chain-Parity Certification CLI.
 *
 * Addresses the open gap noted in TAP-02 §Deployments ("This TAP has not compared
 * X Layer (196) with the text") by running read-only bit-for-bit verification across
 * live combinational, sequential LATCH, REF-hierarchical, and large circuits on X Layer Mainnet.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XLayerClient } from '../src/xlayer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '..', 'reports');

const TARGET_CIRCUITS = [
  { cpu: '0', id: 1, note: 'OnlyTestXLayer #1 (combinational + DeWEB site)' },
  { cpu: '1', id: 1, note: 'My4004 #1 (REF + 2-bit LATCH sequential circuit)' },
  { cpu: '2', id: 1, note: 'Xehemoth #1 (combinational + live 1.2.2.tape DeWEB site)' },
  { cpu: '486', id: 1, note: 'Payguard Circuits #1 (16-input DeFi policy circuit)' },
  { cpu: '486', id: 4, note: 'Payguard Circuits #4 (8-input policy circuit)' },
  { cpu: '489', id: 1, note: 'LawChip #1 (53-input, 2,017-gate large circuit)' },
  { cpu: '491', id: 1, note: 'DECAP #1 (18-input, 9-output, 196-gate circuit)' },
  { cpu: '491', id: 6, note: 'DECAP #6 (66-input, 9-output, 498-gate circuit)' },
];

async function main() {
  const client = new XLayerClient();
  console.log('=== TapeBench X Layer Mainnet TAP-02 Parity Certification ===\n');

  const seal = await client.checkNetworkSeal();
  console.log(`Network: ${seal.network} (chainId ${seal.chainId}) | Block: ${seal.blockNumber}`);
  console.log(`Processors: ${seal.cpuCount} | Seals Verified: ${seal.allSealsVerified} | Dual-Operator Consensus: ${seal.dualOperatorConsensus}\n`);

  const certs = [];
  let totalStepVectors = 0;
  let totalStepPassed = 0;
  let totalEvalVectors = 0;
  let totalEvalPassed = 0;

  for (const t of TARGET_CIRCUITS) {
    const cert = await client.certifyCircuitParity(t.cpu, t.id, 8);
    certs.push({ note: t.note, ...cert });
    totalStepVectors += cert.vectorsTested;
    totalStepPassed += cert.stepMatches;
    totalEvalVectors += cert.evalTested;
    totalEvalPassed += cert.evalMatches;
    console.log(
      `[${cert.passed ? 'PASS' : 'FAIL'}] ${cert.cpuName} #${cert.circuitId} ` +
        `(in=${cert.analysis.nIn}, out=${cert.analysis.nOut}, state=${cert.analysis.nState}, gates=${cert.analysis.nGates}, refs=${cert.analysis.topRefs}) ` +
        `| step=${cert.stepMatches}/${cert.vectorsTested} | eval=${cert.evalMatches}/${cert.evalTested} | latchRevert=${cert.latchEvalRevertVerified}`
    );
  }

  const deweb = await client.inspectDewebSite('1.2.2.tape');
  console.log(
    `\n[DeWEB ${deweb.allHashesVerified ? 'PASS' : 'FAIL'}] ${deweb.canonicalName} (${deweb.container}) ` +
      `| files=${deweb.pathCount} | totalBytes=${deweb.totalBytes} | allSha256Verified=${deweb.allHashesVerified} | live=${deweb.isContainerLive}`
  );

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const report = {
    schema: 'tapebench-xlayer-suite-report/1',
    generatedAt: new Date().toISOString(),
    seal,
    summary: {
      circuitsCertified: certs.length,
      circuitsPassed: certs.filter((c) => c.passed).length,
      totalStepVectors,
      totalStepPassed,
      totalEvalVectors,
      totalEvalPassed,
      dewebVerified: deweb.allHashesVerified,
    },
    certificates: certs,
    dewebSample: deweb,
  };

  const jsonPath = path.join(OUT_DIR, 'xlayer-tap02-certification.json');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  console.log(`\nSaved certification report to ${path.relative(process.cwd(), jsonPath)}`);

  if (report.summary.circuitsPassed !== report.summary.circuitsCertified || !deweb.allHashesVerified) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Certification failed:', err);
  process.exit(1);
});
