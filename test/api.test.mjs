import test from 'node:test';
import assert from 'node:assert/strict';
import { createTapeBenchServer } from '../src/server.js';

function createMockClient() {
  return {
    async checkNetworkSeal() {
      return {
        network: 'X Layer Mainnet',
        chainId: 196,
        area: 2,
        blockNumber: 77791000,
        cpuCount: 493,
        allSealsVerified: true,
        dualOperatorConsensus: true,
        operators: [
          { operator: 'okx', ok: true, blockNumber: 77791000, cpuCount: 493 },
          { operator: 'drpc', ok: true, blockNumber: 77791000, cpuCount: 493 },
        ],
        sealChecks: [],
      };
    },
    async getProcessors() {
      return {
        totalCpus: 493,
        processors: [
          { index: 0, address: '0x839bdd6fa7a66416a609a735e11de5411b98574e', name: 'OnlyTestXLayer', circuitCount: 122 },
        ],
      };
    },
    async readDewebFile(target, filePath) {
      return {
        container: '0xfe3218367d05c32654cf9b60c82c39c2bef448f2',
        path: filePath,
        contentType: 'text/html; charset=utf-8',
        sha256: '0x' + 'ab'.repeat(32),
        size: 20,
        bytes: Buffer.from('<h1>Verified OK</h1>', 'utf8'),
      };
    },
  };
}

test('HTTP server serves static UI, compiler API, seal API, CSP DeWEB preview, and blocks traversal', async (t) => {
  const server = createTapeBenchServer({ xlayerClient: createMockClient() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // 1. Static HTML UI
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /TapeBench/);

  // 2. Health check
  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  assert.equal(health.status, 'ok');
  assert.equal(health.chainId, 196);

  // 3. Network seal endpoint
  const seal = await fetch(`${base}/api/network/seal`).then((r) => r.json());
  assert.equal(seal.cpuCount, 493);
  assert.equal(seal.allSealsVerified, true);

  // 4. Compiler templates + compile + simulate round-trip
  const tpls = await fetch(`${base}/api/compiler/templates`).then((r) => r.json());
  assert.equal(tpls.templates.length, 6);

  const compiled = await fetch(`${base}/api/compiler/compile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: tpls.templates[0].source, optimize: true }),
  }).then((r) => r.json());
  assert.equal(compiled.equivalenceProof.proved, true);
  assert.ok(compiled.tapeoutCalldata.startsWith('0x7bd3ac1d'));

  const sim = await fetch(`${base}/api/compiler/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      netlistHex: compiled.netlistHex,
      nIn: compiled.analysis.nIn,
      nOut: compiled.analysis.nOut,
      inputs: [1, 1, 0, 1, 0], // owner + guardian + within_cap + not paused -> allow_tx=1, alert=0
      state: [],
    }),
  }).then((r) => r.json());
  assert.deepEqual(sim.outputs, [1, 0]);

  // 5. Sandboxed DeWEB file preview sets strict CSP + SHA-256 header
  const dewebRes = await fetch(`${base}/api/deweb/file?target=1.2.2.tape&path=index.html`);
  assert.equal(dewebRes.status, 200);
  assert.ok(dewebRes.headers.get('content-security-policy')?.includes("default-src 'none'"));
  assert.equal(dewebRes.headers.get('x-deweb-sha256'), '0x' + 'ab'.repeat(32));

  // 6. Invalid compile payload returns 400
  const bad = await fetch(`${base}/api/compiler/compile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(bad.status, 400);

  // 7. Path traversal outside public/ is rejected
  const trav = await fetch(`${base}/..%2Fpackage.json`);
  assert.ok(trav.status === 403 || trav.status === 404);
});
