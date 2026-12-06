/**
 * TapeBench Studio Client Application (zero external runtime dependencies).
 */

const $ = (id) => document.getElementById(id);

const state = {
  currentBundle: null,
  inputBits: [],
  latchBits: [],
  beatLog: [],
  lastCert: null,
  lastCompiled: null,
  templates: [],
};

// --- Tab Navigation ---
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${name}`);
  });
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// --- Helpers ---
function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function shortAddr(a) {
  if (!a || a.length < 12) return a || '—';
  return `${a.slice(0, 8)}…${a.slice(-6)}`;
}

function setBanner(elId, msg, kind = '') {
  const el = $(elId);
  if (!msg) {
    el.className = 'status-banner hidden';
    el.textContent = '';
    return;
  }
  el.className = `status-banner ${kind}`;
  el.textContent = msg;
}

function renderKpis(elId, items) {
  $(elId).innerHTML = items
    .map(
      (k) => `
      <div class="kpi">
        <div class="kpi-label">${escapeHtml(k.label)}</div>
        <div class="kpi-val ${k.tone || ''}">${escapeHtml(k.value)}</div>
        ${k.sub ? `<div class="kpi-sub">${escapeHtml(k.sub)}</div>` : ''}
      </div>`
    )
    .join('');
}

async function copyText(text, btnEl) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btnEl.textContent;
    btnEl.textContent = 'Copied!';
    setTimeout(() => (btnEl.textContent = old), 1200);
  } catch {
    btnEl.textContent = 'Copy failed';
  }
}

// --- Interactive SVG Schematic Renderer ---
function renderSchematicSvg(containerId, graph) {
  const wrap = $(containerId);
  if (!graph || !graph.nodes || graph.nodes.length === 0) {
    wrap.innerHTML = '<div class="muted" style="padding:18px;">No gates to display.</div>';
    return;
  }

  const byLayer = new Map();
  for (const n of graph.nodes) {
    if (!byLayer.has(n.layer)) byLayer.set(n.layer, []);
    byLayer.get(n.layer).push(n);
  }

  const colWidth = 152;
  const rowHeight = 46;
  const nodeW = 112;
  const nodeH = 28;
  const padX = 24;
  const padY = 24;

  const layers = [...byLayer.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(...layers.map((l) => byLayer.get(l).length), 1);
  const svgW = Math.max(540, layers.length * colWidth + padX * 2);
  const svgH = Math.max(260, maxRows * rowHeight + padY * 2);

  const coords = new Map();
  for (let colIdx = 0; colIdx < layers.length; colIdx++) {
    const arr = byLayer.get(layers[colIdx]);
    const totalH = arr.length * rowHeight;
    const startY = Math.max(padY, (svgH - totalH) / 2);
    arr.forEach((node, rowIdx) => {
      coords.set(node.id, {
        x: padX + colIdx * colWidth,
        y: startY + rowIdx * rowHeight,
        node,
      });
    });
  }

  const colorMap = {
    CONST: { fill: '#1e293b', stroke: '#64748b' },
    INPUT: { fill: '#0c2d48', stroke: '#38bdf8' },
    NAND: { fill: '#132135', stroke: '#64748b' },
    LATCH: { fill: '#362308', stroke: '#f59e0b' },
    REF: { fill: '#2c1242', stroke: '#a855f7' },
    OUTPUT: { fill: '#083344', stroke: '#22d3ee' },
  };

  let paths = '';
  for (const e of graph.edges) {
    const src = coords.get(e.from);
    const dst = coords.get(e.to);
    if (!src || !dst) continue;
    const x1 = src.x + nodeW;
    const y1 = src.y + nodeH / 2;
    const x2 = dst.x;
    const y2 = dst.y + nodeH / 2 + (e.pin === 0 ? -4 : e.pin === 1 ? 4 : 0);

    const isHigh = e.value === 1;
    const stroke = e.isFeedback ? '#fbbf24' : isHigh ? '#34d399' : '#334155';
    const dash = e.isFeedback ? 'stroke-dasharray="4 3"' : '';
    const width = isHigh ? 2 : 1.25;

    let d;
    if (e.isFeedback) {
      const arcY = Math.min(y1, y2) - 24;
      d = `M ${x1} ${y1} C ${x1 + 32} ${arcY}, ${x2 - 32} ${arcY}, ${x2} ${y2}`;
    } else {
      const dx = Math.max(24, (x2 - x1) * 0.48);
      d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    }
    paths += `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" ${dash} opacity="${isHigh ? '0.95' : '0.72'}" />`;
  }

  let boxes = '';
  for (const { x, y, node } of coords.values()) {
    const style = colorMap[node.kind] || colorMap.NAND;
    const isHigh = node.value === 1;
    const stroke = isHigh ? '#34d399' : style.stroke;
    const badge = node.value === null || node.value === undefined ? '' : node.value === 1 ? ' [1]' : ' [0]';
    const label = `${node.label}${badge}`;
    boxes += `
      <g transform="translate(${x},${y})">
        <rect width="${nodeW}" height="${nodeH}" rx="5" fill="${style.fill}" stroke="${stroke}" stroke-width="${isHigh ? 2 : 1.3}" />
        <text x="${nodeW / 2}" y="${nodeH / 2 + 4}" text-anchor="middle" fill="${isHigh ? '#d1fae5' : '#e2ecf8'}" font-family="monospace" font-size="10.5">${escapeHtml(label.slice(0, 17))}</text>
      </g>`;
  }

  const notice = graph.truncated
    ? `<div class="muted" style="padding:4px 6px 8px;">Showing first ${graph.renderedElements} of ${graph.totalElements.toLocaleString()} elements for responsive SVG rendering (full netlist evaluated in VM &amp; parity certifier).</div>`
    : '';

  wrap.innerHTML = `${notice}<svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg">${paths}${boxes}</svg>`;
}

// --- Network Seal & Processors Bootstrap ---
async function loadNetworkSeal() {
  try {
    const res = await fetch('/api/network/seal');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to read X Layer seal');

    $('pillChain').textContent = `X Layer (${data.chainId})`;
    $('pillChain').className = 'pill pill-ok';
    $('pillBlock').textContent = `Block #${data.blockNumber.toLocaleString()}`;
    $('pillBlock').className = 'pill pill-ok';
    $('pillCpus').textContent = `${data.cpuCount} CPUs`;
    $('pillCpus').className = 'pill pill-ok';
    $('pillSeal').textContent = data.allSealsVerified ? 'Seals: VERIFIED' : 'Seals: DRIFT';
    $('pillSeal').className = `pill ${data.allSealsVerified ? 'pill-ok' : 'pill-warn'}`;
    $('pillRpc').textContent = data.dualOperatorConsensus ? '2-Op Consensus (OKX+dRPC)' : '1-Op Live (OKX)';
    $('pillRpc').className = `pill ${data.dualOperatorConsensus ? 'pill-ok' : 'pill-warn'}`;

    // Render seal audit table in Tab 4
    const tbody = $('sealTable').querySelector('tbody');
    tbody.innerHTML = data.sealChecks
      .map(
        (s) => `
        <tr>
          <td>${escapeHtml(s.name)}</td>
          <td>${escapeHtml(s.proxy)}</td>
          <td>${escapeHtml(s.liveImpl)}</td>
          <td><span class="pill ${s.verified ? 'pill-ok' : 'pill-warn'}">${s.verified ? 'MATCH' : 'MISMATCH'}</span></td>
        </tr>`
      )
      .join('');

    $('operatorBox').innerHTML = data.operators
      .map((op) =>
        op.ok
          ? `<span class="pill pill-ok">${escapeHtml(op.operator.toUpperCase())}: block #${op.blockNumber.toLocaleString()} · cpuCount=${op.cpuCount}</span>`
          : `<span class="pill pill-warn">${escapeHtml(op.operator.toUpperCase())}: unavailable (${escapeHtml(op.error)})</span>`
      )
      .join('');
  } catch (err) {
    $('pillChain').textContent = `RPC Error`;
    $('pillChain').className = 'pill pill-err';
    console.error(err);
  }
}

async function loadProcessors() {
  const res = await fetch('/api/processors');
  const data = await res.json();
  if (!res.ok) return;
  const sel = $('cpuSelect');
  sel.innerHTML = data.processors
    .map(
      (p) =>
        `<option value="${p.index}">#${p.index} — ${escapeHtml(p.name)} (${p.circuitCount} circuits · ${escapeHtml(p.category)})</option>`
    )
    .join('');
  sel.value = '1';
  sel.addEventListener('change', () => {
    $('cpuInput').value = sel.value;
    $('circuitIdInput').value = '1';
    loadCircuit(sel.value, 1);
  });
}

// --- TAB 1: Circuit Explorer & Interactive Simulator ---
function renderPinControls() {
  const b = state.currentBundle;
  if (!b) return;
  const maxTogglePins = 32;
  let html = '';

  html += `<div class="pin-group-title">Inputs (${b.analysis.nIn} bits${b.analysis.nIn > maxTogglePins ? `, showing first ${maxTogglePins}` : ''})</div><div class="pin-row">`;
  if (b.analysis.nIn === 0) {
    html += '<span class="muted">Autonomous circuit (0 inputs)</span>';
  } else {
    for (let i = 0; i < Math.min(b.analysis.nIn, maxTogglePins); i++) {
      const on = state.inputBits[i] === 1;
      html += `<button class="pin-btn ${on ? 'on' : ''}" data-pin-type="in" data-idx="${i}">IN[${i}]=${on ? 1 : 0}</button>`;
    }
  }
  html += '</div>';

  if (b.analysis.nState > 0) {
    html += `<div class="pin-group-title" style="margin-top:8px;">LATCH State (${b.analysis.nState} bits)</div><div class="pin-row">`;
    for (let i = 0; i < Math.min(b.analysis.nState, maxTogglePins); i++) {
      const on = state.latchBits[i] === 1;
      html += `<button class="pin-btn ${on ? 'on' : ''}" data-pin-type="st" data-idx="${i}">Q[${i}]=${on ? 1 : 0}</button>`;
    }
    html += '</div>';
  }

  $('pinControls').innerHTML = html;
  $('pinControls').querySelectorAll('.pin-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      if (btn.dataset.pinType === 'in') state.inputBits[idx] = state.inputBits[idx] ? 0 : 1;
      else state.latchBits[idx] = state.latchBits[idx] ? 0 : 1;
      renderPinControls();
    });
  });
}

function renderBeatLog() {
  const tbody = $('beatLogTable').querySelector('tbody');
  tbody.innerHTML = state.beatLog
    .slice(-12)
    .reverse()
    .map(
      (row) => `
      <tr>
        <td>${row.step}</td>
        <td>${escapeHtml(row.inputs)}</td>
        <td>${escapeHtml(row.state)}</td>
        <td>${escapeHtml(row.outputs)}</td>
        <td>${escapeHtml(row.nextState)}</td>
        <td>${row.chain === null ? 'local' : row.chain ? '<span style="color:#34d399">MATCH</span>' : '<span style="color:#f87171">DIFF</span>'}</td>
      </tr>`
    )
    .join('');
}

async function loadCircuit(cpu, id) {
  setBanner('explorerStatus', `Reading live netlist for CPU ${cpu} #${id} from X Layer Mainnet…`);
  try {
    const res = await fetch(`/api/circuit/${encodeURIComponent(cpu)}/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load circuit');

    state.currentBundle = data;
    state.inputBits = new Array(data.analysis.nIn).fill(0);
    state.latchBits = new Array(data.analysis.nState).fill(0);
    state.beatLog = [];

    const a = data.analysis;
    renderKpis('circuitKpis', [
      { label: 'Processor / Circuit', value: `${data.cpuName} #${data.circuitId}`, sub: shortAddr(data.cpuAddress), tone: 'accent' },
      { label: 'Pins (In / Out / State)', value: `${a.nIn} / ${a.nOut} / ${a.nState}`, sub: a.isSequential ? 'Sequential (LATCH)' : 'Combinational' },
      { label: 'Total Gates (w/ REF)', value: a.nGates.toLocaleString(), sub: `NAND:${a.topNands} LATCH:${a.topLatches} REF:${a.topRefs}` },
      { label: 'Combinational Depth', value: a.combinationalDepth, sub: `${a.netlistBytes.toLocaleString()} bytes (${a.sstore2Chunks} chunk${a.sstore2Chunks > 1 ? 's' : ''})` },
      { label: 'Est. On-Chain eval() Gas', value: a.gasEstimate.estEvalGas.toLocaleString(), sub: `${a.gasEstimate.blockUtilizationPct}% X Layer block` },
      { label: 'TAP-02 Round-Trip', value: data.roundTripExact && data.metadataMatch.gateCountMatches ? 'EXACT PASS' : 'CHECK', sub: `nState:${data.metadataMatch.nStateMatches ? 'ok' : 'diff'} gates:${data.metadataMatch.gateCountMatches ? 'ok' : 'diff'}`, tone: data.roundTripExact ? 'ok' : 'warn' },
    ]);

    $('schematicMeta').textContent = `${data.schematic.renderedElements}/${data.schematic.totalElements} elements · Block #${data.blockNumber?.toLocaleString() || '—'}`;
    renderSchematicSvg('explorerSvgWrap', data.schematic);
    renderPinControls();
    renderBeatLog();
    $('simResultBox').textContent = 'Ready. Toggle pins or click "Verify vs X Layer RPC".';

    $('circuitMetaDetails').innerHTML = `
      <div class="meta-item"><span>Processor Address (X Layer)</span>${escapeHtml(data.cpuAddress)}</div>
      <div class="meta-item"><span>Circuit NFT Owner</span>${escapeHtml(data.owner || '—')}</div>
      <div class="meta-item"><span>ERC-6551 Container</span>${escapeHtml(data.container || '—')} (${data.isOpened ? `OPENED · ${data.sitePathCount} DeWEB file(s)` : 'unopened'})</div>
      <div class="meta-item"><span>Netlist SHA-256</span>${escapeHtml(data.netlistSha256)}</div>
    `;

    if (a.refDependencies.length > 0) {
      $('refClosureBox').innerHTML = `<div class="field-label">REF Sub-Circuit Closure (${a.refDependencies.length})</div>` +
        `<div class="table-wrap compact" style="margin:6px 0 10px;"><table class="data-table"><thead><tr><th>Sub-Processor</th><th>#ID</th><th>nIn</th><th>nOut</th><th>nState</th><th>Gates</th></tr></thead><tbody>` +
        a.refDependencies.map((r) => `<tr><td>${escapeHtml(r.cpu)}</td><td>${escapeHtml(r.cid)}</td><td>${r.nIn}</td><td>${r.nOut}</td><td>${r.nState}</td><td>${r.nGates}</td></tr>`).join('') +
        `</tbody></table></div>`;
    } else {
      $('refClosureBox').innerHTML = '';
    }

    $('rawNetlistBox').textContent = data.netlistHex;
    setBanner('explorerStatus', `Loaded live circuit ${data.cpuName} #${data.circuitId} (${a.nGates.toLocaleString()} gates, ${a.netlistBytes} bytes) from X Layer Mainnet block #${data.blockNumber?.toLocaleString()}.`, 'ok');
  } catch (err) {
    setBanner('explorerStatus', `Error: ${err.message}`, 'err');
  }
}

async function runSimulation({ verifyOnChain = false, advanceClock = false } = {}) {
  const b = state.currentBundle;
  if (!b) return;
  try {
    const res = await fetch(`/api/circuit/${encodeURIComponent(b.cpuAddress)}/${encodeURIComponent(b.circuitId)}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputs: state.inputBits,
        state: state.latchBits,
        verifyOnChain,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Simulation failed');

    renderSchematicSvg('explorerSvgWrap', data.schematic);

    const bitsStr = (arr) => (arr.length === 0 ? '∅' : arr.length <= 16 ? arr.join('') : `${arr.slice(0, 12).join('')}…`);
    state.beatLog.push({
      step: state.beatLog.length + 1,
      inputs: bitsStr(data.inputs),
      state: bitsStr(data.state),
      outputs: `${bitsStr(data.outputs)} (${data.outputsHex})`,
      nextState: `${bitsStr(data.newState)} (${data.newStateHex})`,
      chain: data.chainComparison ? data.chainComparison.match : null,
    });
    renderBeatLog();

    let summary = `outputs = [${data.outputs.join(', ')}] (${data.outputsHex})`;
    if (b.analysis.nState > 0) {
      summary += `\nnewState = [${data.newState.join(', ')}] (${data.newStateHex})`;
    }
    if (data.chainComparison) {
      summary += `\nX Layer step() = out:${data.chainComparison.chainOutputsHex} state:${data.chainComparison.chainNewStateHex} -> ${data.chainComparison.match ? 'EXACT BIT-FOR-BIT MATCH' : 'MISMATCH'}`;
    }
    $('simResultBox').textContent = summary;

    if (advanceClock && b.analysis.nState > 0) {
      state.latchBits = [...data.newState];
      renderPinControls();
    }
  } catch (err) {
    $('simResultBox').textContent = `Error: ${err.message}`;
  }
}

$('btnLoadCircuit').addEventListener('click', () => loadCircuit($('cpuInput').value.trim(), $('circuitIdInput').value.trim()));
$('btnQuickCert').addEventListener('click', () => {
  $('certCpu').value = $('cpuInput').value.trim();
  $('certId').value = $('circuitIdInput').value.trim();
  switchTab('certifier');
  runCertification();
});
$('btnSimLocal').addEventListener('click', () => runSimulation({ verifyOnChain: false, advanceClock: false }));
$('btnSimChain').addEventListener('click', () => runSimulation({ verifyOnChain: true, advanceClock: false }));
$('btnStepClock').addEventListener('click', () => runSimulation({ verifyOnChain: false, advanceClock: true }));
$('btnResetPins').addEventListener('click', () => {
  if (!state.currentBundle) return;
  state.inputBits.fill(0);
  state.latchBits.fill(0);
  renderPinControls();
});
$('btnCopyRawNetlist').addEventListener('click', (e) => copyText($('rawNetlistBox').textContent, e.target));

document.querySelectorAll('.chip[data-cpu]').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('cpuInput').value = chip.dataset.cpu;
    $('circuitIdInput').value = chip.dataset.id;
    loadCircuit(chip.dataset.cpu, chip.dataset.id);
  });
});

// --- TAB 2: TAP-02 Parity Certifier ---
async function runCertification() {
  const cpu = $('certCpu').value.trim();
  const id = $('certId').value.trim();
  const vectors = Number($('certVectors').value || 8);
  setBanner('certStatus', `Executing ${vectors} live differential step()/eval() vectors against X Layer Mainnet for CPU ${cpu} #${id}…`);
  $('btnDownloadCert').disabled = true;

  try {
    const res = await fetch(`/api/circuit/${encodeURIComponent(cpu)}/${encodeURIComponent(id)}/certify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vectors }),
    });
    const cert = await res.json();
    if (!res.ok) throw new Error(cert.error || 'Certification failed');
    state.lastCert = cert;
    $('btnDownloadCert').disabled = false;

    renderKpis('certKpis', [
      { label: 'Verdict', value: cert.passed ? 'CERTIFIED PASS' : 'MISMATCH', tone: cert.passed ? 'ok' : 'warn', sub: `Block #${cert.blockNumber?.toLocaleString()}` },
      { label: 'Circuit', value: `${cert.cpuName} #${cert.circuitId}`, sub: `${cert.analysis.nGates.toLocaleString()} gates · REF:${cert.analysis.topRefs}` },
      { label: 'step() Parity', value: `${cert.stepMatches} / ${cert.vectorsTested}`, tone: cert.stepMatches === cert.vectorsTested ? 'ok' : 'warn' },
      { label: 'eval() Check', value: cert.analysis.isSequential ? (cert.latchEvalRevertVerified ? 'REVERT OK' : 'CHECK') : `${cert.evalMatches} / ${cert.evalTested}`, sub: cert.analysis.isSequential ? 'has latch: use step' : 'combinational', tone: 'ok' },
      { label: 'Round-Trip Bytes', value: cert.roundTripExact ? 'EXACT' : 'DIFF', sub: `${cert.analysis.netlistBytes} B`, tone: cert.roundTripExact ? 'ok' : 'warn' },
    ]);

    $('certDigestLabel').textContent = `Digest: ${cert.certificateDigest.slice(0, 18)}…`;
    $('certTable').querySelector('tbody').innerHTML = cert.stepResults
      .map(
        (r) => `
        <tr>
          <td>#${r.vectorIndex}</td>
          <td>${escapeHtml(r.stateHex)}</td>
          <td>${escapeHtml(r.inputHex)}</td>
          <td>${escapeHtml(r.localOutputsHex)}</td>
          <td>${escapeHtml(r.chainOutputsHex)}</td>
          <td>${escapeHtml(r.localNewStateHex)}</td>
          <td>${escapeHtml(r.chainNewStateHex)}</td>
          <td><span class="pill ${r.match ? 'pill-ok' : 'pill-err'}">${r.match ? 'MATCH' : 'DIFF'}</span></td>
        </tr>`
      )
      .join('');

    setBanner('certStatus', `Certification complete: ${cert.cpuName} #${cert.circuitId} — ${cert.stepMatches}/${cert.vectorsTested} live X Layer step() vectors matched bit-for-bit.`, cert.passed ? 'ok' : 'err');
  } catch (err) {
    setBanner('certStatus', `Certification error: ${err.message}`, 'err');
  }
}

$('btnRunCert').addEventListener('click', runCertification);
$('btnDownloadCert').addEventListener('click', () => {
  if (!state.lastCert) return;
  const blob = new Blob([JSON.stringify(state.lastCert, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tap02-cert-xlayer-${state.lastCert.cpuName.replace(/\W+/g, '_')}-${state.lastCert.circuitId}.json`;
  a.click();
});

// --- TAB 3: TapeHDL Compiler & Gate Optimizer ---
async function loadTemplates() {
  const res = await fetch('/api/compiler/templates');
  const data = await res.json();
  state.templates = data.templates || [];
  const wrap = $('templateChips');
  for (const t of state.templates) {
    const btn = document.createElement('button');
    btn.className = 'chip';
    btn.textContent = t.name;
    btn.title = t.description;
    btn.addEventListener('click', () => {
      $('hdlEditor').value = t.source;
      compileSource();
    });
    wrap.appendChild(btn);
  }
  if (state.templates[0]) {
    $('hdlEditor').value = state.templates[0].source;
    compileSource();
  }
}

async function compileSource() {
  setBanner('compileStatus', 'Compiling & running exhaustive equivalence proof…');
  try {
    const res = await fetch('/api/compiler/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: $('hdlEditor').value,
        optimize: $('chkOptimize').checked,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Compilation error');
    state.lastCompiled = data;

    const opt = data.optimization;
    const eq = data.equivalenceProof;
    renderKpis('compileKpis', [
      { label: 'Active Gates', value: data.analysis.nGates, sub: `NAND:${data.analysis.topNands} LATCH:${data.analysis.topLatches}`, tone: 'accent' },
      { label: 'Baseline Gates', value: opt.baselineGates, sub: `${opt.baselineBytes} B unoptimized` },
      { label: 'Transistors Saved', value: `${opt.gatesSaved >= 0 ? '-' : '+'}${Math.abs(opt.gatesSaved)}`, sub: `${opt.gateReductionPct}% gate reduction`, tone: opt.gatesSaved > 0 ? 'ok' : '' },
      { label: 'Eval Gas Saved', value: opt.evalGasSaved.toLocaleString(), sub: `Active: ${data.analysis.gasEstimate.estEvalGas.toLocaleString()} gas`, tone: opt.evalGasSaved > 0 ? 'ok' : '' },
      { label: 'TAP-02 Equivalence', value: eq.proved ? 'PROVED' : eq.mode, sub: `${eq.vectorsChecked} / ${eq.vectorsChecked} vectors`, tone: eq.proved ? 'ok' : 'warn' },
      { label: 'Netlist Size', value: `${data.netlistBytes} B`, sub: `${data.analysis.sstore2Chunks} SSTORE2 chunk` },
    ]);

    $('compiledSchemMeta').textContent = `in=${data.analysis.nIn} out=${data.analysis.nOut} state=${data.analysis.nState} · depth=${data.analysis.combinationalDepth}`;
    renderSchematicSvg('compiledSvgWrap', data.schematic);
    $('compiledNetlistBox').textContent = data.netlistHex;
    $('compiledCalldataBox').textContent = data.tapeoutCalldata;

    $('proofSummaryLabel').textContent = eq.proved
      ? `All ${eq.vectorsChecked} rows match AST bit-for-bit`
      : `Mode: ${eq.mode}`;
    $('truthTable').querySelector('tbody').innerHTML = (eq.sampleTruthTable || [])
      .map(
        (r) => `
        <tr>
          <td>${r.inputs.join('')}</td>
          <td>${r.state.length ? r.state.join('') : '—'}</td>
          <td>${r.outputs.join('')}</td>
          <td>${r.nextState.length ? r.nextState.join('') : '—'}</td>
        </tr>`
      )
      .join('');

    setBanner(
      'compileStatus',
      `Compiled valid TAP-02 netlist (${data.netlistBytes} bytes, ${data.analysis.nGates} gates; saved ${opt.gatesSaved} gates / ${opt.gateReductionPct}% vs unoptimized). Equivalence: ${eq.proved ? 'EXHAUSTIVELY PROVED' : eq.mode}.`,
      'ok'
    );
  } catch (err) {
    setBanner('compileStatus', `Compile error: ${err.message}`, 'err');
  }
}

$('btnCompile').addEventListener('click', compileSource);
$('btnCopyCompiledNl').addEventListener('click', (e) => copyText($('compiledNetlistBox').textContent, e.target));
$('btnCopyCalldata').addEventListener('click', (e) => copyText($('compiledCalldataBox').textContent, e.target));

// --- TAB 4: DeWEB Inspector & SHA-256 Verifier ---
async function inspectDeweb(target) {
  setBanner('dewebStatus', `Reading ERC-6551 SiteRegistry files & verifying SHA-256 hashes on X Layer for "${target}"…`);
  $('dewebPreviewCard').classList.add('hidden');
  try {
    const res = await fetch(`/api/deweb/inspect?target=${encodeURIComponent(target)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to inspect DeWEB site');

    renderKpis('dewebKpis', [
      { label: 'Target', value: data.canonicalName || shortAddr(data.container), sub: data.cpuName || 'Container', tone: 'accent' },
      { label: 'Files Stored On-Chain', value: data.pathCount, sub: `${data.totalBytes.toLocaleString()} bytes total` },
      { label: 'SHA-256 Verification', value: data.allHashesVerified ? 'ALL MATCH' : 'MISMATCH', tone: data.allHashesVerified ? 'ok' : 'warn', sub: 'Byte-for-byte vs contract' },
      { label: 'SiteRegistry Seal', value: data.registrySealVerified ? 'VERIFIED' : 'DRIFT', tone: data.registrySealVerified ? 'ok' : 'warn' },
      { label: 'DomainBinding Status', value: data.isContainerLive ? 'LIVE' : 'INACTIVE', tone: data.isContainerLive ? 'ok' : 'warn', sub: data.paidUntilIso ? `until ${data.paidUntilIso.slice(0, 10)}` : '—' },
      { label: 'On-Chain Purity', value: data.site100PctPure ? '100% PURE' : 'EXT REFS', tone: data.site100PctPure ? 'ok' : 'warn' },
    ]);

    $('dewebContainerLabel').textContent = `Container: ${data.container}`;
    $('dewebFilesTable').querySelector('tbody').innerHTML = data.files
      .map(
        (f) => `
        <tr>
          <td>${escapeHtml(f.path)}</td>
          <td>${f.size.toLocaleString()} B</td>
          <td>${escapeHtml(f.contentType || '—')}</td>
          <td>${f.chunks}</td>
          <td title="${escapeHtml(f.computedSha256)}">
            <span class="pill ${f.sha256Verified ? 'pill-ok' : 'pill-err'}">${f.sha256Verified ? 'SHA-256 OK' : 'FAIL'}</span>
            ${escapeHtml(f.computedSha256.slice(0, 16))}…
          </td>
          <td>${f.is100PctOnChainPure ? '<span style="color:#34d399">Pure</span>' : `<span style="color:#fbbf24">${f.externalLinks.length} ext</span>`}</td>
          <td><button class="btn btn-ghost btn-sm preview-file-btn" data-target="${escapeHtml(target)}" data-path="${escapeHtml(f.path)}">Preview</button></td>
        </tr>`
      )
      .join('');

    $('dewebFilesTable').querySelectorAll('.preview-file-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.dataset.target;
        const p = btn.dataset.path;
        $('dewebPreviewPath').textContent = `${t}/${p}`;
        $('dewebFrame').src = `/api/deweb/file?target=${encodeURIComponent(t)}&path=${encodeURIComponent(p)}`;
        $('dewebPreviewCard').classList.remove('hidden');
      });
    });

    setBanner('dewebStatus', `Verified ${data.files.length} on-chain file(s) (${data.totalBytes.toLocaleString()} bytes) in X Layer DeWEB container ${data.container}.`, data.allHashesVerified ? 'ok' : 'err');
  } catch (err) {
    setBanner('dewebStatus', `DeWEB error: ${err.message}`, 'err');
  }
}

$('btnInspectDeweb').addEventListener('click', () => inspectDeweb($('dewebTarget').value.trim()));
$('btnRefreshSeal').addEventListener('click', loadNetworkSeal);
document.querySelectorAll('.deweb-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('dewebTarget').value = chip.dataset.target;
    inspectDeweb(chip.dataset.target);
  });
});

// --- Init ---
loadNetworkSeal();
loadProcessors();
loadTemplates();
loadCircuit('1', '1');
inspectDeweb('1.2.2.tape');
