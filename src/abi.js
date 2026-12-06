/**
 * Zero-dependency EVM ABI encoder/decoder with strict bounds checks
 * for untrusted JSON-RPC responses.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });
const MAX_DYNAMIC_BYTES = 16 * 1024 * 1024;
const MAX_ARRAY_ITEMS = 50_000;

export function hexToBytes(hex) {
  const clean = String(hex ?? '').startsWith('0x') ? String(hex).slice(2) : String(hex ?? '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('abi: malformed hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  let out = '0x';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function normalizeAddress(addr) {
  const s = String(addr ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(s)) {
    throw new Error(`abi: invalid address "${addr}"`);
  }
  return s;
}

function encodeWord(n) {
  const v = BigInt(n);
  if (v < 0n || v >= (1n << 256n)) {
    throw new Error('abi: uint256 out of range');
  }
  return v.toString(16).padStart(64, '0');
}

export function encodeCall(selector, types = [], values = []) {
  if (!/^0x[0-9a-fA-F]{8}$/.test(selector)) {
    throw new Error(`abi: invalid selector "${selector}"`);
  }
  if (types.length !== values.length) {
    throw new Error('abi: argument arity mismatch');
  }

  let head = '';
  let tail = '';
  const headSize = types.length * 32;

  for (let i = 0; i < types.length; i++) {
    const type = types[i];
    const val = values[i];
    if (type === 'bytes' || type === 'string') {
      const raw =
        type === 'string'
          ? textEncoder.encode(String(val))
          : val instanceof Uint8Array
            ? val
            : hexToBytes(val);
      head += encodeWord(headSize + tail.length / 2);
      const rawHex = bytesToHex(raw).slice(2);
      const paddedLen = Math.ceil(raw.length / 32) * 64;
      tail += encodeWord(raw.length) + rawHex.padEnd(paddedLen, '0');
    } else if (type === 'address') {
      head += normalizeAddress(val).slice(2).padStart(64, '0');
    } else if (type === 'uint256' || type === 'uint32') {
      head += encodeWord(val);
    } else if (type === 'bool') {
      head += encodeWord(val ? 1 : 0);
    } else if (type === 'bytes32') {
      const b = val instanceof Uint8Array ? val : hexToBytes(val);
      if (b.length !== 32) throw new Error('abi: bytes32 must be 32 bytes');
      head += bytesToHex(b).slice(2);
    } else {
      throw new Error(`abi: unsupported input type "${type}"`);
    }
  }

  return selector.toLowerCase() + head + tail;
}

function readU256(buf, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 32 > buf.length) {
    throw new Error('abi: buffer out of bounds');
  }
  let v = 0n;
  for (let i = 0; i < 32; i++) {
    v = (v << 8n) | BigInt(buf[offset + i]);
  }
  return v;
}

function readOffset(buf, offset) {
  const n = readU256(buf, offset);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('abi: dynamic offset overflow');
  }
  return Number(n);
}

function readDynamicBytes(buf, pos) {
  const len = readOffset(buf, pos);
  if (len > MAX_DYNAMIC_BYTES || pos + 32 + len > buf.length) {
    throw new Error('abi: dynamic bytes out of bounds');
  }
  return buf.slice(pos + 32, pos + 32 + len);
}

export function decodeResult(types, hex) {
  const buf = hexToBytes(hex);
  if (buf.length < types.length * 32) {
    throw new Error(`abi: short return data (${buf.length} bytes for ${types.length} slots)`);
  }

  return types.map((type, index) => {
    const slot = index * 32;
    switch (type) {
      case 'uint':
        return readU256(buf, slot);
      case 'uintNumber':
        return Number(readU256(buf, slot));
      case 'bool': {
        const n = readU256(buf, slot);
        if (n > 1n) throw new Error('abi: invalid boolean value');
        return n === 1n;
      }
      case 'address': {
        const n = readU256(buf, slot);
        return '0x' + (n & ((1n << 160n) - 1n)).toString(16).padStart(40, '0');
      }
      case 'bytes32':
        return bytesToHex(buf.subarray(slot, slot + 32));
      case 'bytes':
        return readDynamicBytes(buf, readOffset(buf, slot));
      case 'string':
        return textDecoder.decode(readDynamicBytes(buf, readOffset(buf, slot)));
      case 'string[]': {
        const arrPos = readOffset(buf, slot);
        const count = readOffset(buf, arrPos);
        if (count > MAX_ARRAY_ITEMS) throw new Error('abi: array too long');
        const base = arrPos + 32;
        const out = [];
        for (let i = 0; i < count; i++) {
          const itemRel = readOffset(buf, base + i * 32);
          out.push(textDecoder.decode(readDynamicBytes(buf, base + itemRel)));
        }
        return out;
      }
      default:
        throw new Error(`abi: unsupported output type "${type}"`);
    }
  });
}
