/**
 * TapeBench HTTP Server — serves the interactive X Layer TapeOut Studio UI
 * and JSON REST API with zero external runtime dependencies.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytesToHex } from './abi.js';
import { CIRCUIT_TEMPLATES, compileTapeHDL } from './compiler.js';
import { XLAYER } from './constants.js';
import { beatCircuit, buildSchematicGraph, loadCircuit, packBits } from './tap02.js';
import { XLayerClient } from './xlayer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, '.' + safePath);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(resolved).pipe(res);
}

export function createTapeBenchServer(options = {}) {
  const client = options.xlayerClient ?? new XLayerClient();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      // Health & network info
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          status: 'ok',
          app: 'TapeBench',
          spec: 'TAP-02 / DeWEB',
          network: XLAYER.name,
          chainId: XLAYER.chainId,
          contracts: XLAYER.contracts,
        });
      }

      // Live ERC-1967 Seal & Dual-Operator Consensus Check
      if (req.method === 'GET' && pathname === '/api/network/seal') {
        const seal = await client.checkNetworkSeal();
        return sendJson(res, 200, seal);
      }

      // Live X Layer Processor List
      if (req.method === 'GET' && pathname === '/api/processors') {
        const indicesParam = url.searchParams.get('indices');
        let indices = null;
        if (indicesParam) {
          indices = indicesParam
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n >= 0)
            .slice(0, 25);
        }
        const data = await client.getProcessors(indices);
        return sendJson(res, 200, data);
      }

      // Live X Layer Circuit Bundle + Decoded Netlist + SVG Schematic
      const circuitMatch = pathname.match(/^\/api\/circuit\/([^/]+)\/(\d+)$/);
      if (req.method === 'GET' && circuitMatch) {
        const [, cpu, id] = circuitMatch;
        const bundle = await client.fetchCircuitBundle(cpu, id);
        const { circuit: _omit, ...publicBundle } = bundle;
        return sendJson(res, 200, publicBundle);
      }

      // Interactive Beat Simulator for any live X Layer circuit (or supplied netlistHex)
      const simMatch = pathname.match(/^\/api\/circuit\/([^/]+)\/(\d+)\/simulate$/);
      if (req.method === 'POST' && simMatch) {
        const [, cpu, id] = simMatch;
        const body = await readJsonBody(req);
        const bundle = await client.fetchCircuitBundle(cpu, id);
        const { circuit } = bundle;
        const inputBits = Array.isArray(body.inputs)
          ? body.inputs.slice(0, circuit.nIn).map((v) => (v ? 1 : 0))
          : new Array(circuit.nIn).fill(0);
        while (inputBits.length < circuit.nIn) inputBits.push(0);

        const stateBits = Array.isArray(body.state)
          ? body.state.slice(0, circuit.nState).map((v) => (v ? 1 : 0))
          : new Array(circuit.nState).fill(0);
        while (stateBits.length < circuit.nState) stateBits.push(0);

        const beat = beatCircuit(circuit, stateBits, inputBits);
        const schematic = buildSchematicGraph(circuit, { signals: beat.signals });

        let chainComparison = null;
        if (body.verifyOnChain) {
          const chainRes = await client.callOnChainStep(
            bundle.cpuAddress,
            BigInt(id),
            packBits(stateBits),
            packBits(inputBits)
          );
          chainComparison = {
            localOutputsHex: bytesToHex(packBits(beat.outputs)),
            chainOutputsHex: bytesToHex(chainRes.outputs),
            localNewStateHex: bytesToHex(packBits(beat.newState)),
            chainNewStateHex: bytesToHex(chainRes.newState),
            match:
              bytesToHex(packBits(beat.outputs)) === bytesToHex(chainRes.outputs) &&
              bytesToHex(packBits(beat.newState)) === bytesToHex(chainRes.newState),
          };
        }

        return sendJson(res, 200, {
          cpuAddress: bundle.cpuAddress,
          circuitId: bundle.circuitId,
          inputs: inputBits,
          state: stateBits,
          outputs: beat.outputs,
          newState: beat.newState,
          outputsHex: bytesToHex(packBits(beat.outputs)),
          newStateHex: bytesToHex(packBits(beat.newState)),
          chainComparison,
          schematic,
        });
      }

      // Live X Layer On-Chain TAP-02 Bit-for-Bit Parity Certifier
      const certMatch = pathname.match(/^\/api\/circuit\/([^/]+)\/(\d+)\/certify$/);
      if ((req.method === 'POST' || req.method === 'GET') && certMatch) {
        const [, cpu, id] = certMatch;
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const vectors = body.vectors ?? Number(url.searchParams.get('vectors') || 8);
        const cert = await client.certifyCircuitParity(cpu, id, vectors);
        return sendJson(res, 200, cert);
      }

      // Compiler Templates
      if (req.method === 'GET' && pathname === '/api/compiler/templates') {
        return sendJson(res, 200, { templates: CIRCUIT_TEMPLATES });
      }

      // Compile + Optimize + Equivalence-Prove TapeHDL -> TAP-02 Netlist
      if (req.method === 'POST' && pathname === '/api/compiler/compile') {
        const body = await readJsonBody(req);
        if (!body.source || typeof body.source !== 'string') {
          return sendJson(res, 400, { error: 'Missing "source" TapeHDL string' });
        }
        const compiled = compileTapeHDL(body.source, { optimize: body.optimize !== false });
        const { circuit: _omit, ...publicCompiled } = compiled;
        return sendJson(res, 200, publicCompiled);
      }

      // Simulate compiled netlist locally (step-by-step for FSM/combinational preview)
      if (req.method === 'POST' && pathname === '/api/compiler/simulate') {
        const body = await readJsonBody(req);
        if (!body.netlistHex || typeof body.nIn !== 'number' || typeof body.nOut !== 'number') {
          return sendJson(res, 400, { error: 'Missing netlistHex, nIn, or nOut' });
        }
        const circuit = loadCircuit(body.netlistHex, body.nIn, body.nOut);
        const inputs = Array.isArray(body.inputs) ? body.inputs.map((v) => (v ? 1 : 0)) : new Array(circuit.nIn).fill(0);
        const state = Array.isArray(body.state) ? body.state.map((v) => (v ? 1 : 0)) : new Array(circuit.nState).fill(0);
        const beat = beatCircuit(circuit, state, inputs);
        const schematic = buildSchematicGraph(circuit, { signals: beat.signals });
        return sendJson(res, 200, {
          inputs,
          state,
          outputs: beat.outputs,
          newState: beat.newState,
          outputsHex: bytesToHex(packBits(beat.outputs)),
          newStateHex: bytesToHex(packBits(beat.newState)),
          schematic,
        });
      }

      // Live X Layer DeWEB Site Inspector (<id>.2.<cpu>.tape or 0x container)
      if (req.method === 'GET' && pathname === '/api/deweb/inspect') {
        const target = url.searchParams.get('target') || '1.2.2.tape';
        const site = await client.inspectDewebSite(target);
        return sendJson(res, 200, site);
      }

      // Verified Single-File Reader (for sandboxed iframe DeWEB preview)
      if (req.method === 'GET' && pathname === '/api/deweb/file') {
        const target = url.searchParams.get('target');
        const filePath = url.searchParams.get('path') || 'index.html';
        if (!target) return sendJson(res, 400, { error: 'Missing target query parameter' });
        const file = await client.readDewebFile(target, filePath);
        res.writeHead(200, {
          'Content-Type': file.contentType,
          'X-DeWEB-SHA256': file.sha256,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
        });
        res.end(Buffer.from(file.bytes));
        return;
      }

      // Static frontend assets
      if (req.method === 'GET') {
        return serveStatic(pathname, res);
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 400, {
        error: err?.message || 'Unexpected error',
      });
    }
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3088);
  const host = process.env.HOST || '127.0.0.1';
  const server = createTapeBenchServer();
  server.listen(port, host, () => {
    console.log(`TapeBench Studio running at http://${host}:${port} (X Layer chainId ${XLAYER.chainId})`);
  });
}
