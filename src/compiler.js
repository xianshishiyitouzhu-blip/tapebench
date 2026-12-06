/**
 * TapeHDL -> TAP-02 NAND/LATCH Netlist Compiler, Gate-Count Optimizer,
 * Exhaustive Equivalence Prover, and X Layer tapeout() Calldata Builder.
 *
 * DSL Grammar:
 *   inputs: a, b, cin
 *   state: q0 = next_expr       (optional sequential LATCH declarations)
 *   wire: x = expr              (optional named intermediate expressions)
 *   outputs:
 *     sum = x ^ cin
 *     cout = (a & b) | (cin & x)
 *
 * Operators (precedence high -> low):
 *   ()  ~ ! (NOT)  & ~& (AND/NAND)  ^ == (XOR/XNOR)  | ~| (OR/NOR)  -> (IMPLIES)  ? : (MUX)
 */

import { bytesToHex, encodeCall } from './abi.js';
import { SELECTORS } from './constants.js';
import {
  OP,
  analyzeCircuit,
  beatCircuit,
  buildSchematicGraph,
  encodeNetlist,
  loadCircuit,
} from './tap02.js';

export const CIRCUIT_TEMPLATES = Object.freeze([
  {
    id: 'defi-withdrawal-guard',
    name: 'DeFi Treasury Withdrawal Guard',
    category: 'DeFi Risk Policy',
    description:
      'On-chain circuit policy for treasury payouts: authorizes transfer only when owner + guardian approve (or owner + timelock), within cap, and not paused; raises alert on paused override attempts.',
    source: `# DeFi Treasury Withdrawal Policy Circuit
inputs: owner_sig, guardian_sig, timelock_ok, within_cap, paused
wire: quorum = (owner_sig & guardian_sig) | (owner_sig & timelock_ok)
outputs:
  allow_tx = quorum & within_cap & ~paused
  alert_flag = (owner_sig & paused) | (quorum & ~within_cap)`,
  },
  {
    id: 'multisig-2of3',
    name: '2-of-3 Hardware Multisig Arbiter',
    category: 'Governance / Custody',
    description:
      'Immutable 2-of-3 signer majority gate with emergency freeze kill-switch.',
    source: `# 2-of-3 Multisig Arbiter with Freeze Kill-Switch
inputs: k1, k2, k3, freeze
wire: quorum = (k1 & k2) | (k1 & k3) | (k2 & k3)
outputs:
  approved = quorum & ~freeze
  quorum_met = quorum`,
  },
  {
    id: 'full-adder-2bit',
    name: '2-Bit Ripple-Carry Adder',
    category: 'Arithmetic Core',
    description:
      'Classic 2-bit binary adder demonstrating multi-output gate sharing & CSE optimization.',
    source: `# 2-Bit Ripple-Carry Adder
inputs: a0, a1, b0, b1, cin
wire: x0 = a0 ^ b0
wire: c1 = (a0 & b0) | (cin & x0)
wire: x1 = a1 ^ b1
outputs:
  s0 = x0 ^ cin
  s1 = x1 ^ c1
  cout = (a1 & b1) | (c1 & x1)`,
  },
  {
    id: 'toggle-counter-2bit',
    name: '2-Bit Clocked Counter (LATCH FSM)',
    category: 'Sequential State Machine',
    description:
      'Stateful 2-bit synchronous counter with enable & synchronous reset using TAP-02 LATCH feedback.',
    source: `# 2-Bit Synchronous Counter using TAP-02 LATCH elements
inputs: en, rst
state: q0 = ~rst & (q0 ^ en)
state: q1 = ~rst & (q1 ^ (q0 & en))
outputs:
  bit0 = q0
  bit1 = q1
  wrap = q0 & q1 & en & ~rst`,
  },
  {
    id: 'comparator-2bit',
    name: '2-Bit Threshold Comparator (A >= B)',
    category: 'Risk / Oracle Threshold',
    description:
      'Compares two 2-bit unsigned integers A=(a1,a0) and B=(b1,b0), outputting gte (A >= B) and eq (A == B).',
    source: `# 2-Bit Unsigned Comparator: A=(a1,a0) vs B=(b1,b0)
inputs: a0, a1, b0, b1
wire: eq1 = a1 == b1
wire: eq0 = a0 == b0
wire: gt1 = a1 & ~b1
wire: gt0 = eq1 & a0 & ~b0
outputs:
  gte = gt1 | gt0 | (eq1 & eq0)
  eq = eq1 & eq0`,
  },
  {
    id: 'parity-4bit',
    name: '4-Bit Even Parity & Non-Zero Detector',
    category: 'Data Integrity / DeWEB',
    description:
      'Computes even parity bit and non-zero flag across a 4-bit nibble.',
    source: `# 4-Bit Parity & Non-Zero Checker
inputs: d0, d1, d2, d3
wire: p01 = d0 ^ d1
wire: p23 = d2 ^ d3
outputs:
  parity = p01 ^ p23
  nonzero = d0 | d1 | d2 | d3`,
  },
]);

// --- Tokenizer & Recursive-Descent Expression Parser ---

function tokenizeExpr(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '~&' || two === '~|' || two === '==' || two === '->') {
      tokens.push({ type: 'OP', value: two });
      i += 2;
      continue;
    }
    if ('()~!&|^?:'.includes(ch)) {
      tokens.push({ type: ch === '(' || ch === ')' ? ch : 'OP', value: ch });
      i++;
      continue;
    }
    if (ch === '0' || ch === '1') {
      if (i + 1 < expr.length && /[A-Za-z0-9_]/.test(expr[i + 1])) {
        throw new Error(`Unexpected character after constant "${ch}" at position ${i}`);
      }
      tokens.push({ type: 'CONST', value: Number(ch) });
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j++;
      const word = expr.slice(i, j);
      const upper = word.toUpperCase();
      if (upper === 'AND') tokens.push({ type: 'OP', value: '&' });
      else if (upper === 'OR') tokens.push({ type: 'OP', value: '|' });
      else if (upper === 'XOR') tokens.push({ type: 'OP', value: '^' });
      else if (upper === 'NOT') tokens.push({ type: 'OP', value: '~' });
      else if (upper === 'NAND') tokens.push({ type: 'OP', value: '~&' });
      else if (upper === 'NOR') tokens.push({ type: 'OP', value: '~|' });
      else if (upper === 'XNOR') tokens.push({ type: 'OP', value: '==' });
      else if (upper === 'TRUE') tokens.push({ type: 'CONST', value: 1 });
      else if (upper === 'FALSE') tokens.push({ type: 'CONST', value: 0 });
      else tokens.push({ type: 'IDENT', value: word });
      i = j;
      continue;
    }
    throw new Error(`Unexpected token "${ch}" in expression "${expr}"`);
  }
  return tokens;
}

function parseExpression(expr) {
  const tokens = tokenizeExpr(expr);
  let pos = 0;

  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  function parseTernary() {
    let cond = parseImplies();
    if (peek()?.type === 'OP' && peek().value === '?') {
      consume();
      const tBranch = parseTernary();
      if (!(peek()?.type === 'OP' && peek().value === ':')) {
        throw new Error('Expected ":" in ternary expression');
      }
      consume();
      const fBranch = parseTernary();
      return { kind: 'MUX', cond, tBranch, fBranch };
    }
    return cond;
  }

  function parseImplies() {
    let left = parseOr();
    while (peek()?.type === 'OP' && peek().value === '->') {
      consume();
      const right = parseOr();
      left = { kind: 'IMPLIES', left, right };
    }
    return left;
  }

  function parseOr() {
    let left = parseXor();
    while (peek()?.type === 'OP' && (peek().value === '|' || peek().value === '~|')) {
      const op = consume().value;
      const right = parseXor();
      left = { kind: op === '|' ? 'OR' : 'NOR', left, right };
    }
    return left;
  }

  function parseXor() {
    let left = parseAnd();
    while (peek()?.type === 'OP' && (peek().value === '^' || peek().value === '==')) {
      const op = consume().value;
      const right = parseAnd();
      left = { kind: op === '^' ? 'XOR' : 'XNOR', left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parseUnary();
    while (peek()?.type === 'OP' && (peek().value === '&' || peek().value === '~&')) {
      const op = consume().value;
      const right = parseUnary();
      left = { kind: op === '&' ? 'AND' : 'NAND', left, right };
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === 'OP' && (peek().value === '~' || peek().value === '!')) {
      consume();
      return { kind: 'NOT', arg: parseUnary() };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of expression');
    if (tok.type === 'CONST') {
      consume();
      return { kind: 'CONST', value: tok.value };
    }
    if (tok.type === 'IDENT') {
      consume();
      return { kind: 'VAR', name: tok.value };
    }
    if (tok.type === '(') {
      consume();
      const inner = parseTernary();
      if (peek()?.type !== ')') throw new Error('Missing closing ")"');
      consume();
      return inner;
    }
    throw new Error(`Unexpected token "${tok.value}"`);
  }

  const ast = parseTernary();
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing token "${tokens[pos].value}"`);
  }
  return ast;
}

/**
 * Parse a TapeHDL source document into structured declarations.
 */
export function parseTapeHDL(source) {
  const lines = String(source ?? '').split(/\r?\n/);
  const inputs = [];
  const states = [];
  const wires = [];
  const outputs = [];
  let inOutputsBlock = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx].replace(/(#|\/\/).*$/, '').trim();
    if (!raw) continue;

    if (/^inputs\s*:/i.test(raw)) {
      inOutputsBlock = false;
      const rest = raw.replace(/^inputs\s*:/i, '').trim();
      if (rest) {
        for (const name of rest.split(',').map((s) => s.trim()).filter(Boolean)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            throw new Error(`Line ${idx + 1}: invalid input name "${name}"`);
          }
          if (inputs.includes(name)) {
            throw new Error(`Line ${idx + 1}: duplicate input "${name}"`);
          }
          inputs.push(name);
        }
      }
      continue;
    }

    if (/^state\s*:/i.test(raw)) {
      inOutputsBlock = false;
      const rest = raw.replace(/^state\s*:/i, '').trim();
      const eqIdx = rest.indexOf('=');
      if (eqIdx === -1) throw new Error(`Line ${idx + 1}: state declaration must be "state: name = expr"`);
      const name = rest.slice(0, eqIdx).trim();
      const expr = rest.slice(eqIdx + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`Line ${idx + 1}: invalid state name "${name}"`);
      }
      states.push({ name, expr, ast: parseExpression(expr) });
      continue;
    }

    if (/^wire\s*:/i.test(raw)) {
      inOutputsBlock = false;
      const rest = raw.replace(/^wire\s*:/i, '').trim();
      const eqIdx = rest.indexOf('=');
      if (eqIdx === -1) throw new Error(`Line ${idx + 1}: wire declaration must be "wire: name = expr"`);
      const name = rest.slice(0, eqIdx).trim();
      const expr = rest.slice(eqIdx + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`Line ${idx + 1}: invalid wire name "${name}"`);
      }
      wires.push({ name, expr, ast: parseExpression(expr) });
      continue;
    }

    if (/^outputs\s*:/i.test(raw)) {
      const rest = raw.replace(/^outputs\s*:/i, '').trim();
      inOutputsBlock = true;
      if (rest) {
        const eqIdx = rest.indexOf('=');
        if (eqIdx === -1) throw new Error(`Line ${idx + 1}: output declaration must be "name = expr"`);
        const name = rest.slice(0, eqIdx).trim();
        const expr = rest.slice(eqIdx + 1).trim();
        outputs.push({ name, expr, ast: parseExpression(expr) });
      }
      continue;
    }

    if (inOutputsBlock || raw.includes('=')) {
      const eqIdx = raw.indexOf('=');
      if (eqIdx === -1) throw new Error(`Line ${idx + 1}: expected "name = expr"`);
      const name = raw.slice(0, eqIdx).trim();
      const expr = raw.slice(eqIdx + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`Line ${idx + 1}: invalid output name "${name}"`);
      }
      outputs.push({ name, expr, ast: parseExpression(expr) });
      continue;
    }

    throw new Error(`Line ${idx + 1}: unrecognized statement "${raw}"`);
  }

  if (outputs.length === 0) {
    throw new Error('Circuit must declare at least 1 output');
  }

  // Validate identifier namespace uniqueness
  const declared = new Set(inputs);
  for (const s of states) {
    if (declared.has(s.name)) throw new Error(`Duplicate signal name "${s.name}"`);
    declared.add(s.name);
  }
  for (const w of wires) {
    if (declared.has(w.name)) throw new Error(`Duplicate signal name "${w.name}"`);
    declared.add(w.name);
  }

  return { inputs, states, wires, outputs };
}

function evalAst(ast, env) {
  switch (ast.kind) {
    case 'CONST':
      return ast.value ? 1 : 0;
    case 'VAR': {
      if (!(ast.name in env)) throw new Error(`Unknown signal "${ast.name}"`);
      return env[ast.name] ? 1 : 0;
    }
    case 'NOT':
      return 1 - evalAst(ast.arg, env);
    case 'AND':
      return evalAst(ast.left, env) & evalAst(ast.right, env);
    case 'NAND':
      return 1 - (evalAst(ast.left, env) & evalAst(ast.right, env));
    case 'OR':
      return evalAst(ast.left, env) | evalAst(ast.right, env);
    case 'NOR':
      return 1 - (evalAst(ast.left, env) | evalAst(ast.right, env));
    case 'XOR':
      return evalAst(ast.left, env) ^ evalAst(ast.right, env);
    case 'XNOR':
      return 1 - (evalAst(ast.left, env) ^ evalAst(ast.right, env));
    case 'IMPLIES':
      return (1 - evalAst(ast.left, env)) | evalAst(ast.right, env);
    case 'MUX':
      return evalAst(ast.cond, env) ? evalAst(ast.tBranch, env) : evalAst(ast.fBranch, env);
    default:
      throw new Error(`Unknown AST node ${ast.kind}`);
  }
}

/**
 * Synthesize parsed TapeHDL into a strictly valid TAP-02 netlist.
 * When optimize=true, applies constant folding, double-NOT cancellation,
 * commutative structural CSE (hash-consing), and dead-gate elimination
 * while enforcing TAP-02 §3 output placement (final nOut elements in exact order).
 */
function synthesizeNetlist(parsed, optimize = true) {
  const nIn = parsed.inputs.length;
  const nOut = parsed.outputs.length;

  // Build internal DAG nodes first (id 0 = const 0, 1 = const 1, 2..2+nIn-1 = inputs)
  const nodes = [];
  const nextId = () => 2 + nIn + nodes.length;
  const cse = new Map();
  const notOf = new Map(); // nodeId -> inverted source nodeId (if node is NOT(x))

  function emitNand(a, b, forceNoOptimize = false) {
    if (optimize && !forceNoOptimize) {
      if (a === 0 || b === 0) return 1;
      if (a === 1 && b === 1) return 0;
      if (a === 1 && notOf.has(b)) return notOf.get(b);
      if (b === 1 && notOf.has(a)) return notOf.get(a);
      if (a === b && notOf.has(a)) return notOf.get(a);
      // Complement law: NAND(x, NOT(x)) = 1
      if ((notOf.has(a) && notOf.get(a) === b) || (notOf.has(b) && notOf.get(b) === a)) {
        return 1;
      }
      // Normalize NOT(x) as NAND(x, x) for maximal CSE sharing
      const x = a === 1 ? b : b === 1 ? a : a;
      const y = a === 1 ? b : b === 1 ? a : b;
      const lo = x <= y ? x : y;
      const hi = x <= y ? y : x;
      const key = `${lo}:${hi}`;
      if (cse.has(key)) return cse.get(key);

      const id = nextId();
      nodes.push({ op: OP.NAND, ins: [lo, hi], id });
      cse.set(key, id);
      if (lo === hi) notOf.set(id, lo);
      return id;
    }

    const id = nextId();
    nodes.push({ op: OP.NAND, ins: [a, b], id });
    return id;
  }

  function emitNot(x) {
    return emitNand(x, x);
  }

  function emitAnd(a, b) {
    const t = emitNand(a, b);
    return emitNot(t);
  }

  function emitOr(a, b) {
    return emitNand(emitNot(a), emitNot(b));
  }

  function emitXor(a, b) {
    if (optimize) {
      // 4-NAND optimal XOR
      const n1 = emitNand(a, b);
      const n2 = emitNand(a, n1);
      const n3 = emitNand(b, n1);
      return emitNand(n2, n3);
    }
    // Unoptimized textbook XOR: (a & ~b) | (~a & b)
    return emitOr(emitAnd(a, emitNot(b)), emitAnd(emitNot(a), b));
  }

  function emitMux(c, t, f) {
    if (optimize) {
      // 4-NAND optimal 2:1 MUX: NAND(NAND(c, t), NAND(NOT(c), f))
      const nc = emitNot(c);
      const a = emitNand(c, t);
      const b = emitNand(nc, f);
      return emitNand(a, b);
    }
    return emitOr(emitAnd(c, t), emitAnd(emitNot(c), f));
  }

  const env = new Map();
  for (let i = 0; i < nIn; i++) {
    env.set(parsed.inputs[i], 2 + i);
  }

  // Allocate LATCH nodes first (their d pin will be wired forward after synthesis)
  const latchNodes = [];
  for (const s of parsed.states) {
    const id = nextId();
    const node = { op: OP.LATCH, ins: [0], id, stateName: s.name };
    nodes.push(node);
    latchNodes.push({ decl: s, node });
    env.set(s.name, id);
  }

  function lower(ast) {
    switch (ast.kind) {
      case 'CONST':
        return ast.value ? 1 : 0;
      case 'VAR': {
        if (!env.has(ast.name)) throw new Error(`Undeclared identifier "${ast.name}"`);
        return env.get(ast.name);
      }
      case 'NOT':
        return emitNot(lower(ast.arg));
      case 'NAND':
        return emitNand(lower(ast.left), lower(ast.right));
      case 'AND':
        return emitAnd(lower(ast.left), lower(ast.right));
      case 'OR':
        return emitOr(lower(ast.left), lower(ast.right));
      case 'NOR':
        return emitNot(emitOr(lower(ast.left), lower(ast.right)));
      case 'XOR':
        return emitXor(lower(ast.left), lower(ast.right));
      case 'XNOR':
        return emitNot(emitXor(lower(ast.left), lower(ast.right)));
      case 'IMPLIES':
        return emitNand(lower(ast.left), emitNot(lower(ast.right)));
      case 'MUX':
        return emitMux(lower(ast.cond), lower(ast.tBranch), lower(ast.fBranch));
      default:
        throw new Error(`Unsupported AST kind "${ast.kind}"`);
    }
  }

  for (const w of parsed.wires) {
    env.set(w.name, lower(w.ast));
  }

  // Wire forward LATCH d pins
  for (const { decl, node } of latchNodes) {
    node.ins = [lower(decl.ast)];
  }

  // Lower outputs
  const rawOutputIds = parsed.outputs.map((o) => lower(o.ast));

  // Now schedule elements so that the final nOut elements produce EXACTLY rawOutputIds in order!
  // For any output that is already a sink NAND gate (not depended on by later outputs or other gates),
  // we can place it directly in the tail slot without adding a buffer; otherwise emit a clean
  // double-NOT (2 NANDs) or constant-producing NAND (1 NAND) in the tail slot.
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  // Dead-gate elimination: find all nodes reachable from outputs + latches
  const reachable = new Set();
  const stack = [...rawOutputIds, ...latchNodes.map((l) => l.node.id), ...latchNodes.map((l) => l.node.ins[0])];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id < 2 + nIn || reachable.has(id)) continue;
    reachable.add(id);
    const n = nodeMap.get(id);
    if (n) {
      for (const inp of n.ins) stack.push(inp);
    }
  }

  // Count how many times each node is consumed by non-output nodes or other outputs
  const consumers = new Map();
  for (const id of reachable) {
    const n = nodeMap.get(id);
    if (!n || n.op === OP.LATCH) continue; // LATCH can forward-reference tail slots cleanly!
    for (const inp of n.ins) {
      consumers.set(inp, (consumers.get(inp) || 0) + 1);
    }
  }

  // Identify outputs that can sit directly as final tail elements (unique NANDs with 0 combinational consumers)
  const tailDirectSet = new Set();
  const outSeen = new Set();
  const tailPlan = rawOutputIds.map((id) => {
    const n = nodeMap.get(id);
    if (
      optimize &&
      n &&
      n.op === OP.NAND &&
      (consumers.get(id) || 0) === 0 &&
      !outSeen.has(id)
    ) {
      outSeen.add(id);
      tailDirectSet.add(id);
      return { mode: 'DIRECT', id };
    }
    if (id === 0) return { mode: 'CONST0' };
    if (id === 1) return { mode: 'CONST1' };
    // Double-invert buffer: first emits NOT(id) into body, tail emits NOT(notId)
    return { mode: 'BUFFER', id };
  });

  // Body elements: LATCHes first, then all reachable non-tail NANDs in topological order,
  // plus first-stage NOT gates for BUFFER outputs.
  const ordered = [];
  const remap = new Map();
  remap.set(0, 0);
  remap.set(1, 1);
  for (let i = 0; i < nIn; i++) remap.set(2 + i, 2 + i);

  const allocSignal = () => 2 + nIn + ordered.length;

  // 1. Place LATCHes
  const emittedLatches = [];
  for (const { node } of latchNodes) {
    const newSig = allocSignal();
    remap.set(node.id, newSig);
    const el = { op: OP.LATCH, ins: [0], _origD: node.ins[0] };
    ordered.push(el);
    emittedLatches.push(el);
  }

  // 2. Place reachable body NANDs (in original topological order)
  for (const node of nodes) {
    if (node.op !== OP.NAND) continue;
    if (!reachable.has(node.id)) continue;
    if (tailDirectSet.has(node.id)) continue;
    const newSig = allocSignal();
    remap.set(node.id, newSig);
    ordered.push({
      op: OP.NAND,
      ins: [remap.get(node.ins[0]), remap.get(node.ins[1])],
    });
  }

  // 3. Emit first-stage inverters for any BUFFER outputs before the tail nOut block
  const bufferInverters = new Map();
  for (let idx = 0; idx < tailPlan.length; idx++) {
    const item = tailPlan[idx];
    if (item.mode === 'BUFFER') {
      const mappedSrc = remap.get(item.id);
      const invSig = allocSignal();
      ordered.push({ op: OP.NAND, ins: [mappedSrc, mappedSrc] });
      bufferInverters.set(idx, invSig);
    }
  }

  // 4. Emit the exact final nOut output elements in output declaration order
  for (let idx = 0; idx < tailPlan.length; idx++) {
    const item = tailPlan[idx];
    if (item.mode === 'DIRECT') {
      const node = nodeMap.get(item.id);
      const newSig = allocSignal();
      remap.set(item.id, newSig);
      ordered.push({
        op: OP.NAND,
        ins: [remap.get(node.ins[0]), remap.get(node.ins[1])],
      });
    } else if (item.mode === 'CONST0') {
      ordered.push({ op: OP.NAND, ins: [1, 1] });
    } else if (item.mode === 'CONST1') {
      ordered.push({ op: OP.NAND, ins: [0, 0] });
    } else if (item.mode === 'BUFFER') {
      const invSig = bufferInverters.get(idx);
      ordered.push({ op: OP.NAND, ins: [invSig, invSig] });
    }
  }

  // 5. Patch LATCH forward-reference d signals now that remap is complete
  for (const el of emittedLatches) {
    el.ins = [remap.get(el._origD)];
    delete el._origD;
  }

  const netlistBytes = encodeNetlist(ordered);
  const circuit = loadCircuit(netlistBytes, nIn, nOut);
  return { elements: ordered, netlistBytes, circuit };
}

/**
 * Exhaustively prove mathematical equivalence between TapeHDL AST semantics
 * and a compiled TAP-02 circuit across all 2^(nIn + nState) combinations.
 */
function proveEquivalence(parsed, circuit) {
  const totalBits = parsed.inputs.length + parsed.states.length;
  if (totalBits > 10) {
    return {
      proved: false,
      mode: 'skipped_too_large',
      vectorsChecked: 0,
      mismatches: 0,
    };
  }

  const totalVectors = 1 << totalBits;
  let mismatches = 0;
  const sampleTruthTable = [];

  for (let mask = 0; mask < totalVectors; mask++) {
    const inputBits = [];
    const stateBits = [];
    const env = {};

    for (let i = 0; i < parsed.inputs.length; i++) {
      const b = (mask >> i) & 1;
      inputBits.push(b);
      env[parsed.inputs[i]] = b;
    }
    for (let s = 0; s < parsed.states.length; s++) {
      const b = (mask >> (parsed.inputs.length + s)) & 1;
      stateBits.push(b);
      env[parsed.states[s].name] = b;
    }
    for (const w of parsed.wires) {
      env[w.name] = evalAst(w.ast, env);
    }

    const expectedOutputs = parsed.outputs.map((o) => evalAst(o.ast, env));
    const expectedNextState = parsed.states.map((s) => evalAst(s.ast, env));

    const actual = beatCircuit(circuit, stateBits, inputBits);

    const outOk = expectedOutputs.every((v, idx) => v === actual.outputs[idx]);
    const stOk = expectedNextState.every((v, idx) => v === actual.newState[idx]);
    if (!outOk || !stOk) mismatches += 1;

    if (sampleTruthTable.length < 32) {
      sampleTruthTable.push({
        inputs: inputBits,
        state: stateBits,
        outputs: actual.outputs,
        nextState: actual.newState,
      });
    }
  }

  return {
    proved: mismatches === 0,
    mode: 'exhaustive_truth_table',
    vectorsChecked: totalVectors,
    mismatches,
    sampleTruthTable,
  };
}

/**
 * Compile TapeHDL source to TAP-02 binary netlist, compare unoptimized vs optimized
 * gate counts (Transistor savings), run exhaustive equivalence proof, build schematic,
 * and generate ready-to-broadcast X Layer tapeout(bytes,uint32,uint32) calldata.
 */
export function compileTapeHDL(source, options = {}) {
  const parsed = parseTapeHDL(source);
  const unoptimized = synthesizeNetlist(parsed, false);
  const optimized = synthesizeNetlist(parsed, true);

  const active = options.optimize === false ? unoptimized : optimized;
  const proof = proveEquivalence(parsed, active.circuit);
  const unoptProof = proveEquivalence(parsed, unoptimized.circuit);

  const analysis = analyzeCircuit(active.circuit, active.netlistBytes.length);
  const baselineAnalysis = analyzeCircuit(unoptimized.circuit, unoptimized.netlistBytes.length);

  const gatesSaved = unoptimized.circuit.nGates - optimized.circuit.nGates;
  const gateReductionPct =
    unoptimized.circuit.nGates > 0
      ? Number(((gatesSaved / unoptimized.circuit.nGates) * 100).toFixed(1))
      : 0;

  const netlistHex = bytesToHex(active.netlistBytes);
  const tapeoutCalldata = encodeCall(
    SELECTORS.tapeout,
    ['bytes', 'uint32', 'uint32'],
    [active.netlistBytes, active.circuit.nIn, active.circuit.nOut]
  );

  // Sample zero-input beat for schematic highlighting
  const zeroBeat = beatCircuit(
    active.circuit,
    new Array(active.circuit.nState).fill(0),
    new Array(active.circuit.nIn).fill(0)
  );
  const schematic = buildSchematicGraph(active.circuit, { signals: zeroBeat.signals });

  return {
    spec: 'TAP-02',
    names: {
      inputs: parsed.inputs,
      states: parsed.states.map((s) => s.name),
      outputs: parsed.outputs.map((o) => o.name),
    },
    netlistHex,
    netlistBytes: active.netlistBytes.length,
    analysis,
    optimization: {
      baselineGates: baselineAnalysis.nGates,
      optimizedGates: analysis.nGates,
      gatesSaved,
      gateReductionPct,
      baselineBytes: unoptimized.netlistBytes.length,
      optimizedBytes: optimized.netlistBytes.length,
      transistorsSaved: gatesSaved,
      evalGasSaved: baselineAnalysis.gasEstimate.estEvalGas - analysis.gasEstimate.estEvalGas,
      baselineProved: unoptProof.proved,
    },
    equivalenceProof: proof,
    tapeoutCalldata,
    schematic,
    circuit: active.circuit,
  };
}
