# TapeBench — TapeOut X Layer Circuit Studio, Parity Certifier & DeWEB Verifier

[![CI](https://github.com/xianshishiyitouzhu-blip/tapebench/actions/workflows/ci.yml/badge.svg)](https://github.com/xianshishiyitouzhu-blip/tapebench/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**TapeBench** is a zero-dependency full-stack developer studio, circuit compiler, **TAP-02** on-chain parity certifier, and **DeWEB (`*.2.*.tape`)** byte-level verifier built specifically for the **TapeOut protocol on X Layer Mainnet (`chainId 196`, area code `2`)**.

> **Closing the X Layer TAP-02 Gap:** The official [`TAP-02`](https://github.com/TapeOutProtocol/TAPs/blob/main/TAPs/TAP-02.md) specification (*Circuit Netlist Format and Evaluation Semantics*) previously verified only BNB Smart Chain and explicitly left X Layer (`chainId 196`) unverified. TapeBench ships a conforming JS TAP-02 engine (`NAND` / `LATCH` / recursive `REF`) and live read-only differential certification proving **100% bit-for-bit parity** against deployed X Layer Mainnet processors (`block #77,795,250`, `493` live processors, dual-operator `OKX + dRPC` consensus).

---

## Core Capabilities

1. **Live X Layer Processor & Circuit Explorer**
   - Reads directly from X Layer Mainnet (`https://rpc.xlayer.tech` + `https://xlayer.drpc.org`) across all **493+** deployed TapeOut processors (`factory.cpuCount()`, `cpuAt(i)`, `nextId()`).
   - Decodes raw `netlist(id)` bytes (including recursive `REF` sub-circuit closures), verifies canonical decode → re-encode round-trip integrity, renders an **interactive SVG logic gate schematic** (highlighting live `0`/`1` signals and amber dashed `LATCH` feedback arcs), and supports live pin toggling, clock stepping, and on-chain `step()` verification.

2. **TAP-02 Bit-for-Bit On-Chain Parity Certifier & Gas Profiler**
   - Runs edge-case and deterministic seeded vectors through **both** live X Layer Mainnet `NetlistVM` (`eval()` / `step()`) and TapeBench's local TAP-02 evaluator.
   - Verifies `nState` & `gateCount` parity against `circuitInfo(id)`, confirms sequential circuits revert `eval()` with `has latch: use step`, computes combinational depth, SSTORE2 chunk count, Transistor burn, and estimated `eval()` / `tapeout()` gas, and exports a SHA-256-fingerprinted **JSON Verification Certificate**.

3. **TapeHDL → TAP-02 Compiler & PoD Gate Optimizer**
   - Compiles readable combinational and sequential (`LATCH`) boolean/policy expressions (`~ & | ^ ~& ~| == -> ?:`) into strictly conforming TAP-02 binary netlists.
   - Runs **constant folding, complement laws, double-NOT cancellation, optimal 4-NAND XOR/MUX lowering, commutative structural CSE (hash-consing), and dead-gate elimination**, achieving **36.6%–67.9% gate reduction** (directly reducing Transistor token burn and EVM execution gas) across 6 built-in templates.
   - Runs **exhaustive truth-table equivalence proofs** (all `2^(nIn + nState)` states) and exports ready-to-broadcast `tapeout(bytes,uint32,uint32)` (`0x7bd3ac1d`) ABI calldata.

4. **DeWEB (`<id>.2.<cpu>.tape`) Inspector & ERC-1967 Seal Auditor**
   - Resolves canonical X Layer TapeOut names (`1.2.2.tape`, `1.2.0.tape`, `2.2.0.tape`) or raw ERC-6551 container addresses via `Opener.accountOf` / `isOpened`.
   - Audits **fail-closed ERC-1967 proxy & beacon implementations** (`ProcessorFactory`, `CircuitBeacon`, `TransistorBeacon`, `SiteRegistry`, `DomainBinding`) with **dual-operator RPC consensus (`OKX` + `dRPC`)**.
   - Lists `SiteRegistry` files via `pathsRange`, fetches raw bytes (`read` / 96 KB chunked `readRange`), verifies **SHA-256 byte-for-byte** against on-chain `fileInfo`, audits **100% on-chain HTML purity** (detecting external `http(s)://` origin leaks), and renders verified files inside a strict CSP-sandboxed preview iframe.

---

## Verified X Layer Mainnet Contracts (`chainId 196`)

| Contract | X Layer Mainnet Address | Live Verified Implementation / Role |
|---|---|---|
| **ProcessorFactory** (ERC-1967 Proxy) | `0x1f09daefa827f02cbb40967cc91b259763760761` | `0x336e9f0f4c3fee7c8c803377e4dea00293f4ae2a` (`493` CPUs) |
| **CircuitBeacon** | `0xf70d1ed4f62cf3780157b0b421b7e2f45bd0991c` | `0x977f217887e085d298cb3819cdad5a0ee35f29b2` |
| **TransistorBeacon** | `0x1059ad62cabb6a6925bb65aa617300556c60a51b` | `0x265bf10fab9ddec0ee0a649c6b9db845f1b9a06b` |
| **ContainerOpener** (ERC-6551) | `0x536add8f30f03b69f6fbf29d425a816a0dc50106` | Deterministic circuit container resolver |
| **SiteRegistry** (DeWEB Store) | `0xd6efb7adcc9c83dc4924ad56f6a8e4e969b9adb6` | `0xa85c4143d1d4a77f54b8e4ecc9e6d1418afea45f` |
| **DomainBinding** (DeWEB Live Status) | `0x68809fd2fb343aa57d0aeb7f33defe477c9666f9` | `0x5ebf29b80789e548907c707530c3c7607c4347df` |

---

## Measured X Layer Mainnet Parity Certification (`block #77,795,250`)

Generated live by `npm run certify:xlayer` (full reproducible artifact in [`reports/xlayer-tap02-certification.json`](reports/xlayer-tap02-certification.json)):

| Live Processor | `#ID` | Pins (`in/out/state`) | Gates | `REF`s | `step()` Parity | `eval()` Parity | Result |
|---|---:|---|---:|---:|---|---|---|
| `OnlyTestXLayer` (`#0`) | 1 | `2 / 1 / 0` | 4 | 0 | **8 / 8** | **4 / 4** | PASS |
| `My4004` (`#1`) | 1 | `0 / 1 / 2` (LATCH) | 10 | 1 | **8 / 8** | Reverts `has latch` | PASS |
| `Xehemoth` (`#2`) | 1 | `2 / 1 / 0` | 3 | 0 | **8 / 8** | **4 / 4** | PASS |
| `Payguard Circuits` (`#486`) | 1 | `16 / 1 / 0` | 38 | 0 | **8 / 8** | **4 / 4** | PASS |
| `Payguard Circuits` (`#486`) | 4 | `8 / 1 / 0` | 49 | 0 | **8 / 8** | **4 / 4** | PASS |
| `LawChip` (`#489`) | 1 | `53 / 5 / 0` | **2,017** | 0 | **8 / 8** | **4 / 4** | PASS |
| `DECAP` (`#491`) | 1 | `18 / 9 / 0` | 196 | 0 | **8 / 8** | **4 / 4** | PASS |
| `DECAP` (`#491`) | 6 | `66 / 9 / 0` | 498 | 0 | **8 / 8** | **4 / 4** | PASS |

- **Totals:** `8/8` circuits certified, **`64/64` `step()` vectors**, **`28/28` `eval()` vectors**, `8/8` canonical byte-for-byte decode/re-encode round-trips, `5/5` ERC-1967 proxy/beacon seals verified, **OKX + dRPC dual-operator consensus verified**.
- **Live DeWEB Verification (`1.2.2.tape`):** Container `0xfe3218367d05c32654cf9b60c82c39c2bef448f2` (`index.html` `37,514 B` + `.well-known/taperelay.json` `220 B` = `37,734 B`), `2/2` SHA-256 digests matched byte-for-byte, `isContainerLive = true`.

---

## Compiler & Gate Optimizer Benchmarks

| Template | Pins (`in/out/state`) | Unoptimized Gates | Optimized Gates | Transistors Saved | Reduction | Netlist Size | Exhaustive Proof |
|---|---|---:|---:|---:|---:|---:|---|
| `full-adder-2bit` | `5 / 3 / 0` | 56 | **18** | **-38** | **67.9%** | 126 B | `32 / 32` |
| `defi-withdrawal-guard` | `5 / 2 / 0` | 24 | **12** | **-12** | **50.0%** | 84 B | `32 / 32` |
| `comparator-2bit` | `4 / 2 / 0` | 42 | **21** | **-21** | **50.0%** | 147 B | `16 / 16` |
| `parity-4bit` | `4 / 2 / 0` | 40 | **21** | **-19** | **47.5%** | 147 B | `16 / 16` |
| `multisig-2of3` | `4 / 2 / 0` | 19 | **11** | **-8** | **42.1%** | 77 B | `16 / 16` |
| `toggle-counter-2bit` (FSM) | `2 / 3 / 2` | 41 | **26** | **-15** | **36.6%** | 176 B | `16 / 16` |

---

## Architecture

```
public/ (Self-Contained Studio UI — Zero External CDN Assets)
  ├── index.html   (4-tab silicon CAD workbench)
  ├── styles.css   (Wafer-grid responsive dark theme)
  └── app.js       (Interactive SVG schematic, beat stepper, certifier, compiler, DeWEB preview)
        │
        ▼ HTTP JSON REST API (zero external npm packages)
src/
  ├── server.js    (Node http server, strict path-traversal guard, CSP DeWEB iframe endpoint)
  ├── tap02.js     (TAP-02 decoder, encoder, §3 validator, §4 VM, §5 packing, §7 depth/gate bounds)
  ├── compiler.js  (TapeHDL parser, NAND/LATCH synthesizer, CSE/DCE optimizer, truth-table prover)
  ├── xlayer.js    (Multi-operator OKX+dRPC JSON-RPC client, REF loader, parity certifier, DeWEB)
  ├── abi.js       (Bounds-checked EVM ABI encoder/decoder for untrusted RPC outputs)
  └── constants.js (Official X Layer chainId 196 contracts, selectors, ERC-1967 seals, gas model)
```

---

## Quick Start

Requires **Node.js `>= 20`** (`0` external npm packages to install).

```bash
# 1. Clone the repository
git clone https://github.com/xianshishiyitouzhu-blip/tapebench.git
cd tapebench

# 2. Run the interactive web studio (default http://127.0.0.1:3088)
npm start

# 3. Run deterministic unit tests (official TAP-02 vectors + compiler + API)
npm run test:unit

# 4. Run full suite including live X Layer Mainnet integration tests ($0 gas, read-only)
npm test

# 5. Re-run live X Layer TAP-02 parity certification report
npm run certify:xlayer
```

### REST API Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/health` | Service metadata and X Layer contract map |
| `GET` | `/api/network/seal` | Live ERC-1967 proxy/beacon seal audit + OKX/dRPC consensus |
| `GET` | `/api/processors?indices=0,1,2` | Live X Layer TapeOut processor metadata & circuit counts |
| `GET` | `/api/circuit/:cpu/:id` | Decode live netlist + recursive REF closure + SVG schematic |
| `POST` | `/api/circuit/:cpu/:id/simulate` | Run 1 beat locally with optional live X Layer `step()` check |
| `POST` | `/api/circuit/:cpu/:id/certify` | Multi-vector differential parity certification & JSON receipt |
| `GET` | `/api/compiler/templates` | Return built-in TapeHDL circuit templates |
| `POST` | `/api/compiler/compile` | Compile, optimize, prove equivalence, generate `tapeout()` calldata |
| `POST` | `/api/compiler/simulate` | Simulate a compiled netlist locally |
| `GET` | `/api/deweb/inspect?target=1.2.2.tape` | Resolve container, verify SHA-256 of all files, audit HTML purity |
| `GET` | `/api/deweb/file?target=1.2.2.tape&path=index.html` | Serve verified single file with strict CSP & `X-DeWEB-SHA256` header |

---

## Target Users & Commercial Model

- **Target Users:**
  1. **TapeOut & X Layer dApp Builders** shipping policy, game, or identity circuits (e.g., treasury guards, risk verifiers, on-chain games) who need readable TapeHDL compilation, gate visualization, and pre-deployment validation before burning Transistor tokens.
  2. **FabX / Proof-of-Design (PoD) Optimizers** competing to minimize gate counts while preserving exact mathematical equivalence against target specifications.
  3. **DeWEB Publishers & Auditors** deploying permanent `*.2.*.tape` frontends via TapeKit/TapeCode who need automated SHA-256 verification, SSTORE2 cost budgeting, and 100% on-chain purity checks.
- **Revenue Model:**
  - **Open Core (Free):** Interactive studio, live X Layer explorer, single-circuit parity checks, and local TapeHDL compiler.
  - **Pro / Builder SaaS (`$29/mo` or OKB/USDT usage credits):** Automated GitHub Actions CI equivalence certificates, advanced multi-pass ABC/SAT logic synthesis reducing Transistor burn by 40–70% (direct positive ROI on every taped-out circuit), and DeWEB release pre-flight checks.
  - **Protocol / Enterprise SLA:** Managed multi-operator X Layer attestation APIs (aligned with TAP-16 / TAP-21 proof-verified reads) and custom circuit audit reports for institutional DeFi risk guardians.

---

## License

- Application code: **MIT** ([`LICENSE`](LICENSE)).
- Conformance test vectors (`data/tap02-vectors.json`, SHA-256 `1a02f5cf991c130a22dc6cc6ee93d0f8fe0720afed081665fa8b8018aefd203b`): derived from the public [`TapeOutProtocol/TAPs`](https://github.com/TapeOutProtocol/TAPs) repository (CC0/MIT).
