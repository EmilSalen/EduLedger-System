# EduLedger — School Donation and Distribution Management System

**Version 0.1.0** · Electron 33 desktop application · SQLite (better-sqlite3) · Ethereum anchoring on Base Sepolia

EduLedger is a Windows desktop application for managing school donations, inventory, beneficiary enrolment, consent records, and distributions — with an optional blockchain anchoring layer that proves a ledger checkpoint was published to Base Sepolia.

---

## Table of contents

1. [What the application does](#1-what-the-application-does)
2. [Technology stack](#2-technology-stack)
3. [Repository layout](#3-repository-layout)
4. [Installation](#4-installation)
5. [Running the application](#5-running-the-application)
6. [Where EduLedger stores its data](#6-where-eduledger-stores-its-data)
7. [Configuration](#7-configuration)
8. [Database and schema](#8-database-and-schema)
9. [Building the Windows installer and portable executable](#9-building-the-windows-installer-and-portable-executable)
10. [Blockchain implementation](#10-blockchain-implementation)
11. [Automated testing and validation](#11-automated-testing-and-validation)
12. [Security model](#12-security-model)
13. [Known limitations](#13-known-limitations)
14. [License](#14-license)

---

## 1. What the application does

EduLedger serves a single school. A staff member records who donated what, approves incoming donations, keeps track of physical stock, enrols the children who receive supplies, records parental consent, and issues distributions against that stock.

The application has ten pages, each behind the sidebar:

| Page | Purpose |
|---|---|
| **Dashboard** | Summary figures — donation totals, approval counts, inventory health, recent activity. |
| **Donors** | Donor and organisation records, with contact details and lifetime totals. |
| **Donations** | Incoming donations: monetary and physical. New donations start as *Pending* and must be approved or rejected before they affect stock. |
| **Inventory** | Stock items, their quantities, condition and movement history, plus low-stock thresholds. |
| **Beneficiaries** | Children who receive supplies, their section, and consent status. Consent can be anonymised. |
| **Distributions** | Issues of stock to beneficiaries. A distribution draws down inventory and can be completed or cancelled. |
| **Reports** | Live charts derived from the real database, plus links to the pages that own the two working CSV exports. |
| **Activity Log** | Read-only audit trail of recorded events. |
| **Blockchain** | Anchor status, wallet metadata, contract reads, batch verification and submission. |
| **Settings** | Organisation details, UI preferences, database backup and restore, blockchain connection. |

A **global search** in the top bar searches donors, donations, and stock items at once. It deliberately excludes beneficiaries, distributions, and donor contact details — see [§12 Security model](#12-security-model).

---

## 2. Technology stack

| Layer | Choice | Notes |
|---|---|---|
| Shell | Electron **33.4.11** | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. |
| Renderer | Plain HTML / CSS / ES modules | **No framework and no bundler.** What you edit is what runs. |
| Database | SQLite via **better-sqlite3 12.11.1** | Synchronous API; the pinned version is mandatory (see below). |
| Blockchain | **ethers 6.x** | Base Sepolia (chain id `84532`) anchoring. |
| Legacy DB | **mysql2 3.x** | Retained for the pre-SQLite migration path only; not used by the current build. |
| Packaging | **electron-builder 26.18.0** | NSIS installer + portable executable, x64, packaged into `app.asar`. |
| Typography | Fraunces, Public Sans, JetBrains Mono | Self-hosted `.woff2`, works fully offline. |

**Why better-sqlite3 is pinned to 12.11.1.** Version 13.x is built against a different Node ABI and crashes Electron 33 on load. Do not upgrade it without rebuilding the native module for the Electron ABI (`electron-builder` does this automatically during a build) and re-running the whole test suite.

**A note on `package.json`.** The committed `package.json` declares only the three runtime dependencies (`better-sqlite3`, `ethers`, `mysql2`) and has no `scripts` section. Electron, `electron-builder` and `@electron/rebuild` are recorded in `package-lock.json` as development dependencies but are not listed in `package.json`, so `npm install` / `npm ci` alone installs the runtime packages only — **not** Electron. This is the shipped state of the verified release and is reproduced here verbatim; [§4 Installation](#4-installation) gives the exact commands that work around it.

---

## 3. Repository layout

```
EduLedger-System/
├── src/
│   ├── main/                     # Electron main process
│   │   ├── main.js               # Window creation and app lifecycle
│   │   ├── preload.js            # The whitelisted contextBridge (window.eduledger)
│   │   ├── database/
│   │   │   ├── index.js          # Connection, bootstrap, schema versioning, backup/restore
│   │   │   ├── migrate-v0.js     # Legacy v0 → v2 migration
│   │   │   └── mysql-legacy.js   # Legacy MySQL reader (migration source only)
│   │   ├── ipc/register.js       # Every IPC handler, in one place
│   │   ├── blockchain/           # Provider, preflight, deploy, anchor, wallet store
│   │   │   └── artifacts/        # EduLedgerAnchor ABI
│   │   └── services/             # Business logic: donors, donations, inventory,
│   │                             # beneficiaries, distributions, reports, CSV export,
│   │                             # backup/restore, anchoring, hashing, money, dates,
│   │                             # and the events module behind the Activity Log
│   └── renderer/                 # The entire UI
│       ├── index.html            # App shell, CSP, sidebar, topbar
│       ├── styles/               # tokens / base / layout / components
│       ├── assets/fonts/         # Self-hosted woff2
│       └── js/
│           ├── app.js            # Boot, global search, notifications, routes
│           ├── router.js         # Hash router (#/dashboard, #/donors, …)
│           ├── icons.js          # Inline SVG icon set
│           ├── data/api.js       # Renderer-side API layer over the bridge
│           ├── data/sample-data.js  # Fabricated fallback content for browser preview
│           ├── components/ui.js  # Shared render helpers
│           └── pages/            # One module per page
├── database/
│   ├── schema-sqlite.sql         # Authoritative SQLite schema (v2): tables, triggers, indexes
│   ├── schema.sql                # Original MySQL schema (historic reference)
│   ├── legacy-v0-schema.sql      # Legacy v0 SQLite schema (schema only) — the v0 migration source
│   ├── seed.js                   # Seed script
│   └── test-db.js                # Test database builder
├── contracts/                    # Foundry project for the on-chain anchor contract
│   ├── src/EduLedgerAnchor.sol   # The contract source
│   ├── test/EduLedgerAnchor.t.sol# Foundry test suite for the contract
│   ├── approved/
│   │   └── EduLedgerAnchor.json  # The APPROVED build artifact (byte-pinned by SHA-256)
│   ├── scripts/disasm.js         # Dependency-free bytecode inspector + 37 self-tests
│   ├── BYTECODE-SENTINEL-APPROVAL.md  # How the bytecode approval was reached
│   ├── foundry.toml              # Pinned toolchain: solc 0.8.39, optimizer 200, cancun
│   └── lib/forge-std/            # Foundry standard library v1.17.0 (vendored)
├── scripts/                      # Automated test + validation suites and blockchain tooling
├── assets/icon.png
├── config-examples/              # Sanitized templates — copy these, never the real ones
├── electron-builder.production.json
├── electron-builder.stage6c.json
├── package.json
└── package-lock.json
```

---

## 4. Installation

### Requirements

- **Windows 10 or 11**, x64
- **Node.js 18+** (developed on Node 22/24) with npm
- Git (optional, only to clone)

### Steps

```bash
git clone https://github.com/EmilSalen/EduLedger-System.git
cd EduLedger-System
npm install
```

`npm install` downloads `better-sqlite3`'s prebuilt binary for the current Node ABI. If that fails, it falls back to compiling from source, which requires the **Visual Studio Build Tools** and **Python**.

> **Using the packaged application instead?** Download `EduLedger-Setup-0.1.0.exe` from the *EduLedger 0.1.0* release on this repository and run it. No Node.js installation is needed.

### Installing Electron and the packaging toolchain

The committed `package.json` lists only the runtime dependencies, so the command above does **not** install Electron. To get a working development environment, install the dev toolchain explicitly. Two options:

**Option A — install the tooling without touching the committed manifest.** This leaves `package.json` and `package-lock.json` exactly as shipped:

```bash
npm install --no-save electron@33.4.11 electron-builder@26.18.0 @electron/rebuild@4.2.1
```

> **Do not run `npm install` without `--no-save` after this.** npm rewrites `package-lock.json` and drops the `devDependencies` block that the committed lockfile carries, which would leave the repository's dependency record inconsistent with the released artifacts.

**Option B — use `npx` on demand.** No local install at all; `npx` fetches the package into its cache for the single invocation:

```bash
npx --yes electron@33.4.11 .
```

Both routes give the same Electron 33.4.11 runtime that the released build uses. Option A is better if you intend to build installers or run the Electron-hosted test suites, because those need `electron` and `electron-builder` resolvable from `node_modules`.

### Verifying the native module against the Electron ABI

`better-sqlite3` is a native addon, and the copy installed for Node's ABI is **not** the copy Electron loads. Check the ABI binding before going further:

```bash
npx electron scripts/abi-check.js
```

The script opens a file-backed temporary database inside the real Electron runtime and asserts that `SELECT 1`, `PRAGMA foreign_keys`, WAL mode, create/insert/read-back, and transaction rollback all work. It exits 0 only when every check passes.

If it fails with `ELECTRON-ABI-FAILED`, rebuild the native module for the Electron ABI:

```bash
npx electron-rebuild -f -w better-sqlite3
```

---

## 5. Running the application

The committed `package.json` has no `scripts` section, so the commands below are invoked directly rather than through `npm run`.

| Command | What it does |
|---|---|
| `npx electron .` | Launches the Electron desktop application (1440×900 window). |
| `node scripts/preview-server.js` | Serves the UI in a browser at `http://localhost:4173` — no Electron, same pages, sample data. |
| `npx electron scripts/screenshot.js` | Boots Electron headlessly, walks the hash routes, writes PNGs to `shots/`. |

`node scripts/preview-server.js` is convenient for styling work. `npx electron .` is the real application. Both load the same renderer code; there is no browser-only Electron-only divergence except that the browser preview has no IPC bridge and therefore falls back to the sample dataset.

To run against a **disposable** database instead of the real one, set `EDULEDGER_DB_PATH` before starting:

```bash
set EDULEDGER_DB_PATH=C:\Temp\eduledger-scratch\test.db
npx electron .
```

The application creates the schema fresh at that path. This is the mechanism every test suite in `scripts/` uses, and it is how you can exercise the app without touching real records.

---

## 6. Where EduLedger stores its data

All runtime state lives under the Windows per-user application-data directory:

```
%APPDATA%\EduLedger\
├── eduledger.db              # The SQLite database (schema v2)
├── dev-wallet.json           # Development wallet, encrypted via Electron safeStorage
├── contract.json             # Deployed contract address + approved bytecode hashes
├── rpc.json                  # Base Sepolia RPC endpoint
└── mysql.json                # Legacy MySQL profile (unused by the current build)
```

**None of these files belong in version control.** `config-examples/` holds sanitized templates with placeholder values for each of them. `.gitignore` excludes them by name.

The database path can be overridden with the `EDULEDGER_DB_PATH` environment variable (takes precedence over `%APPDATA%`). The wallet, contract, and RPC paths always follow `%APPDATA%\EduLedger`.

---

## 7. Configuration

Copy the relevant example from `config-examples/` into `%APPDATA%\EduLedger\`, then edit it.

### `rpc.json` — chain connection

```json
{
  "schemaVersion": 1,
  "network": "base-sepolia",
  "rpcUrl": "https://sepolia.base.org",
  "chainId": 84532
}
```

The provider **fails closed**. It validates `schemaVersion`, `network`, URL shape and `chainId` against the file, and then independently issues a raw `eth_chainId` call and compares the result byte-for-byte against `84532` before it will build an ethers provider. `staticNetwork` is set so ethers cannot silently follow the endpoint to a different chain. If any check fails, the provider enters a *blocked* state and refuses every subsequent operation with a labelled reason.

### `contract.json` — deployed contract

```json
{
  "network": "base-sepolia",
  "chainId": 84532,
  "address": "0x…",
  "deployedAt": "2026-…",
  "approvedCreationSha256": "…",
  "approvedRuntimeSha256": "…"
}
```

The two SHA-256 values pin the **approved contract bytecode**. Before any deployment or submission the app re-hashes its local artifact and compares it against these values; a mismatch aborts the operation. This is what prevents an altered contract from being deployed or called.

### `dev-wallet.json` — development signing key

Created only by an explicit action, via `npx electron scripts/wallet-create.js` or the Settings page. The private key is encrypted with Electron `safeStorage` (DPAPI on Windows) and stored only as ciphertext. There is **no plaintext fallback** — if `safeStorage` is unavailable, wallet creation fails closed rather than writing an unprotected key.

The file is tagged `purpose: "development-only"`, and the loader refuses any file with a different tag, so a future school-authority wallet can never pass through this store by accident.

---

## 8. Database and schema

`database/schema-sqlite.sql` is the authoritative schema — **17 tables, 15 triggers**. It is applied as a whole on first launch and re-applied on migration.

Key design points:

- **Schema versioning** through SQLite's `PRAGMA user_version`, currently `SCHEMA_VERSION = 2`. The pragma is issued by `src/main/database/index.js`, not by the `.sql` file. The application refuses to open a database whose version it does not understand, and migrates v0 (legacy) and v1 databases forward automatically.
- **Money is stored as integer minor units** (centavos), never floats. `src/main/services/money.js` is the single place that converts to and from a display string, and a `CHECK` constraint caps values at what fits.
- **Triggers enforce the invariants** the UI assumes — for example, a donation cannot be created as already approved, and stock cannot go negative on departure.
- **Consent** is a free-text staff name (`consent_recorded_by TEXT`), not a user foreign key, so a consent record survives staff turnover.
- **Single-actor design.** The application is a single-school, single-administrator tool. `ensureSingleActor` seeds the one required user on a fresh install inside a `BEGIN IMMEDIATE` transaction, so two processes starting simultaneously cannot produce a broken install.

The legacy MySQL schema is retained at `database/schema.sql` as the historic reference and as the source for the v0 → v2 migration (`src/main/database/migrate-v0.js`).

**The v0 → v2 migration is tested from a synthetic fixture, never real records.** `database/legacy-v0-schema.sql` holds the legacy schema *only*; `scripts/make-v0-fixture.js` builds a throwaway v0 database at run time from invented records ("Sample Community Org", "Sample Individual Donor", "Sample Staff"). The fixture is written to a temporary directory, migrated, and deleted. No donor, beneficiary, school, or transaction from a real installation is stored in this repository, and the migration suite never opens `%APPDATA%\EduLedger\eduledger.db`.

---

## 9. Building the Windows installer and portable executable

```bash
npx electron-builder --config electron-builder.production.json
```

This produces, in the output directory:

| Artifact | Contents |
|---|---|
| `EduLedger-Setup-0.1.0.exe` | NSIS installer (per-machine off, one-click, user-level install). |
| `EduLedger-Portable-0.1.0.exe` | Single-file portable build that runs without installing. |
| `EduLedger-Setup-0.1.0.exe.blockmap` | Differential-update map for the installer. |

Both are x64. The application source is packed into `app.asar`; the `better-sqlite3` native module is unpacked to `app.asar.unpacked` because it cannot be loaded from inside an archive.

### Building to a different directory without touching existing artifacts

`electron-builder.production.json` sets `directories.output` to `release-final`. To produce a build somewhere else — for example to keep an already-published release intact — override it on the command line:

```bash
npx electron-builder --config electron-builder.production.json --config.directories.output=release-next
```

This CLI override changes **only** the output directory. `appId`, `productName`, `files`, `win.icon`, `win.target`, and both `artifactName` patterns are identical, so the resulting executables are the same products, not a variant.

### Verifying a build

```bash
# Does the packaged app.asar match this source tree?
node scripts/verify-packaged-asar.js release-next/win-unpacked/resources/app.asar
```

`verify-packaged-asar.js` extracts the archive to a temporary directory, compares the shipped application files byte-for-byte against the source tree, asserts the schema shape (17 tables, 15 triggers, the v2 consent column), asserts the schema-version pragma in the database bootstrap, checks the corrected donation-search predicate, checks the Reports page carries no report-file promise, and confirms no wallet, RPC, contract or database material is packaged. It requires `@electron/asar`:

```bash
npm install --no-save @electron/asar
```

---

## 10. Blockchain implementation

EduLedger does not store donation records on-chain. Instead it periodically **anchors a checkpoint** — a hash that commits to the current state of the ledger — to a smart contract on Base Sepolia. Anyone can then read the contract and confirm that the school's records were committed to at a specific point in time, without exposing who donated what.

### The flow

```
Record ──► Verify ──► Anchor ──► Confirm
   │          │          │           │
   │          │          │           └─ block confirmation + receipt
   │          │          └─ main process signs, then submits the transaction
   │          └─ preflight: chain identity, contract bytecode, wallet readiness
   └─ ordinary SQLite writes, no chain contact
```

### Modules

| File | Responsibility |
|---|---|
| `src/main/blockchain/provider.js` | Builds and **verifies** the Base Sepolia provider. Fail-closed chain identification. No contact at require time. |
| `src/main/blockchain/preflight.js` | Runs every precondition before an anchor: chain identity, contract presence, approved-bytecode match, wallet readiness. |
| `src/main/blockchain/wallet-store.js` | Development wallet storage, encrypted with Electron `safeStorage`. Fail closed. |
| `src/main/blockchain/deploy.js` | Scriptable contract deployment with bytecode-sentinel approval checks against `contract.json`. |
| `src/main/blockchain/anchor.js` | Builds the anchor payload and its hash from the current ledger state. |
| `src/main/services/anchoring.js` | The anchor workflow: plan → submit → confirm, batch-oriented. |
| `src/main/services/anchor-data.js` | Batch membership and verification data access. |
| `src/main/blockchain/artifacts/EduLedgerAnchor.abi.json` | The contract ABI. |

### Safety properties

- **The renderer never signs.** `blockchain:wallet-status` returns only existence, address and timestamps. Private-key material is loaded exclusively in the main process, and only at the moment a signature is required.
- **Chain identity is checked before every sensitive operation**, not just at connect time, so a switched endpoint cannot silently redirect a transaction.
- **Bytecode is pinned.** The approved creation and runtime hashes in `contract.json` must match the local artifact, checked at a fixed byte offset with a terminator sentinel.
- **No automatic anchoring.** Every submission is an explicit user action.

### The contract project (`contracts/`)

The anchor contract lives in its own Foundry project so that the approval decision in `contracts/BYTECODE-SENTINEL-APPROVAL.md` can be re-verified independently of the Electron application.

| Path | What it is |
|---|---|
| `contracts/src/EduLedgerAnchor.sol` | The contract source. |
| `contracts/test/EduLedgerAnchor.t.sol` | Foundry tests for the contract. |
| `contracts/approved/EduLedgerAnchor.json` | The **approved** compiler artifact. Its whole-file SHA-256 is the value hard-coded in `src/main/blockchain/deploy.js` as `APPROVED.artifactFileSha256`, and the application refuses to run if the local artifact does not hash to exactly that value. |
| `contracts/scripts/disasm.js` | A dependency-free bytecode inspector with 37 self-tests. Run `node contracts/scripts/disasm.js` to check the sentinel boundaries. |
| `contracts/foundry.toml` | The pinned toolchain: solc `0.8.39`, optimizer on with 200 runs, `evm_version = cancun`, `bytecode_hash = "ipfs"`, `cbor_metadata = true`, `via_ir = false`. |
| `contracts/lib/forge-std/` | Foundry standard library v1.17.0, vendored so the project builds without network access. |

Rebuilding and byte-comparing the artifact requires the [Foundry](https://book.getfoundry.sh/getting-started/installation) toolchain:

```bash
cd contracts
forge build --force --quiet
```

The rebuild gate compares the freshly compiled artifact byte-for-byte against `contracts/approved/EduLedgerAnchor.json`. A mismatch aborts the deployment before anything is signed or broadcast — this is the `BUILD_REPRODUCTION_MISMATCH` stop condition.

---

## 11. Automated testing and validation

The `scripts/` directory holds the automated suites. They are plain Node programs — no test framework — and each one is run directly.

### The suites

| Script | What it verifies |
|---|---|
| `test-stage-a-controls.js` | Global search scope, privacy, error isolation, read-only behaviour, and the Reports page honesty rules. |
| `test-v0-migration.js` | Legacy v0 → v2 migration: preservation, rollback on failure, idempotency, re-opening. |
| `test-backup-restore.js` | Backup creation, restore, schema-version validation, and rollback. |
| `test-csv-export.js` | CSV export content, escaping, and spreadsheet-injection guarding. |
| `test-triggers.js` | Every database trigger fires when it should and stays silent when it should not. |
| `test-services.js` | Service-layer behaviour against a disposable database. |
| `test-ipc.js` | The preload allowlist and the registered handler set are identical. |
| `test-hashing.js` | The ledger hashing implementation. |
| `test-blockchain.js` | Blockchain layer against a local stub endpoint — never the live network. |
| `test-provider-rpc.js` | Provider chain-identity verification, including the mismatch cases. |
| `test-anchoring.js` | Anchor receipt handling and batch workflows. |
| `test-deploy-tooling.js` | Deployment tooling and the bytecode-approval checks. |
| `stage6a-preflight-regression.js` | The preflight gate: every failure mode refuses the operation. |
| `stage6b-app-path-rehearsal.js` | End-to-end rehearsal of the anchoring path inside a real app process. |
| `single-actor-seed-regression.js` | The single-actor seed, including concurrent first launch. |
| `stage4-app-validation.js` | Broad application validation across all modules. |
| `stage4-consent-fix-regression.js` | Consent storage and the v1 → v2 consent migration. |

Supporting helpers in the same directory:

| Script | What it is |
|---|---|
| `abi-check.js` | Electron-ABI gate for the native SQLite module. |
| `verify-packaged-asar.js` | Verifies a built `app.asar` against the source tree. |
| `make-v0-fixture.js` | Builds a **synthetic** legacy v0 database at run time, so the migration suite needs no real records checked into the repository. |
| `stage2-review.js`, `stage3a-review.js`, `stage3b-review.js`, `stage3c-review.js` | Stage review harnesses for the SQLite conversion. |
| `stage3c-smoke.js`, `test-stage4-workflows.js` | Service-level smoke and workflow suites. |
| `stage4-ui-screenshots.js` | Visible-window UI validation across the hash routes. |
| `stage6c-integrity-sweep.js`, `stage6c-packaged-rehearsal.js`, `stage6c-runner.js` | Packaged-build integrity and rehearsal tooling. |
| `migrate-stage1.js`, `inspect-test-db-state.js` | Migration and read-only inspection helpers. |
| `wallet-create.js`, `wallet-reseal.js` | Development-wallet creation and key re-sealing. |
| `deploy-anchor.js`, `verify-anchor.js`, `anchor-batch.js`, `abi-check.js` | Blockchain deployment, verification and batching tooling. |
| `preview-server.js`, `screenshot.js` | Browser preview server and screenshot capture. |

### Running them

```bash
node scripts/test-stage-a-controls.js
node scripts/test-v0-migration.js
# …and so on
```

**Every suite must run against a disposable database.** They set `EDULEDGER_DB_PATH` to a temporary path themselves, so they cannot touch the real `%APPDATA%\EduLedger\eduledger.db`. Please keep that property — it is what makes the suites safe to run at any time.

Several suites open a real Electron window and drive the renderer through the DevTools Protocol. They need a graphical session and will fail in a headless CI environment; on Windows, run them from an interactive desktop. Those suites must be started with Electron (`npx electron scripts/stage4-app-validation.js`), not plain Node, so the native module loads against the right ABI.

---

## 12. Security model

- **Context isolation.** The renderer runs with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`. It has no filesystem or Node access.
- **A narrow, explicit IPC surface.** `src/main/preload.js` lists every channel the renderer may call, and `src/main/ipc/register.js` registers the handler for each one. A test asserts the two sets are identical — there is no generic SQL channel and no catch-all.
- **No secrets cross the bridge.** Database paths, wallet paths and key material stay in the main process. The renderer receives typed results only.
- **Consent privacy.** The global search covers donors, donations, and stock items only. It never returns beneficiary records, distribution records, donor email addresses, phone numbers, addresses, or notes. This is asserted by test, not merely by convention.
- **Fail closed everywhere.** Encryption unavailable, chain identity unproven, bytecode unapproved, schema version unknown, RPC misconfigured — each of these refuses the operation with a labelled reason instead of degrading silently.
- **The wallet is development-only.** It is a per-install signing key for test-network anchoring. It is not, and must not become, the school's real authority wallet.

---

## 13. Known limitations

- **Windows only.** The application targets Windows; the DPAPI-backed `safeStorage` wallet and the NSIS installer are Windows-specific.
- **Single-school, single-administrator.** There is no multi-tenant or multi-operator role model beyond the seeded single actor.
- **Blockchain anchoring is opt-in and uses Base Sepolia (a test network).** It provides tamper-evidence for the ledger, not confidentiality — the data itself stays local.
- **The Reports page produces no report files.** It shows live charts and links to the two pages that own the working CSV exports. No PDF or spreadsheet generation is implemented, and the UI does not claim otherwise.
- **No automatic backup schedule.** Backup and restore are user-initiated from Settings.

---

## 14. License

MIT. See the repository for details.

---

*Maintained by Emil Joy Salen for the Mabini Colleges Application Development and Emerging Technologies subject.*
