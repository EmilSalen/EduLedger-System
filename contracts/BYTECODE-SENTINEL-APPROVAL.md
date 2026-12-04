# EduLedger Stage 3A — Bytecode INVALID Sentinel Authorization Record (Task 4D, corrected by Task 4E, approved by Task 4G)

Date: 2026-11-22 (corrected by Task 4E; APPROVED by Task 4G on 2026-11-22 — see Sections 8 and 9)
Status: **APPROVED — NARROW EXCEPTIONS ONLY.** The project owner has explicitly approved the two exact
INVALID sentinel findings listed in Section 3. This approval is narrow: it covers only these two exact
findings, in these two exact bytecode artifacts, at these two exact offsets — and nothing else. Any
changed bytecode hash, changed offset, different artifact, or any additional INVALID instruction
requires a new independent investigation and its own explicit project-owner approval. This approval
does NOT constitute deployment authorization.

---

## 1. Task 4B — original verdict and findings

Task 4B (production bytecode security inspection, read-only) inspected the compiled
`EduLedgerAnchor` artifacts with the corrected inspector (`scripts/disasm.js`, 37/37 selftests)
and returned **Verdict B — Investigation required**, with two findings:

| # | Bytecode region | Offset (bytes) | Byte | Opcode | Context recorded by Task 4B |
|---|-----------------|---------------:|------|--------|------------------------------|
| 1 | Runtime (767 bytes) | 713 | 0xFE | INVALID | Last byte of the executable region, immediately after the unconditional `JUMP` (0x56) at offset 712 (tail of the `#utility.yul` `abi_decode(bytes,(bytes))` helper). |
| 2 | Creation (817 bytes) | 49 | 0xFE | INVALID | Last byte of the init region, immediately after the unconditional `RETURN` (0xF3) at offset 48 (end of the solc deploy stub). |

All other Task 4B checks were clean: provenance (source SHA-256
`be48f9910dda0cfc7efd76d8131f2d857db427711589bfa4e46ed516ba9f5c70`; all 7 compiler config pins
verified in both `foundry.toml` and the artifact metadata), bytecode sizes matching expectations
(creation 817 bytes / runtime 767 bytes), exact creation-to-runtime suffix correspondence, strict
CBOR metadata trailer parse (keys `ipfs` + `solc`, no `experimental` entry), boundary-valid
decoding of both regions, zero occurrences of the five forbidden opcodes (`CALL`/`CALLCODE`/
`DELEGATECALL`/`STATICCALL`/`SELFDESTRUCT`), zero undefined opcodes, no truncated pushes, and
zero findings from the advisory lint and assembly cross-checks.

Task 4B follow-up evidence (byte-level, static analysis): neither sentinel byte is a JUMPDEST;
the full JUMPDEST inventories (24 in the runtime executable region, 1 in init at offset 14)
exclude both offsets; no pushed constant equals either offset; the runtime's 12 `ADD`s were each
resolved in context (none produces a jump target); each sentinel sits after an unconditional
terminator (`JUMP` at 712, `RETURN` at 48) so sequential execution cannot reach either byte.

## 2. Task 4C — compiler-source explanation and conclusion

Task 4C (research only) established from the Solidity compiler source why these bytes exist:

- The sentinel is appended by the EVM assembler, not by Solidity-level codegen. In
  `libevmasm/Assembly.cpp`, function `Assembly::assembleLegacy()`, Solidity 0.8.39 executes:
  `if (!m_subs.empty() || !m_data.empty() || !m_auxiliaryData.empty())` then appends one
  `0xFE` byte, with the in-source comment "Append an INVALID here to help tests find
  miscompilation."
- For the runtime assembly, `m_auxiliaryData` always holds the CBOR metadata (the
  `bytecode_hash = "ipfs"` + `cbor_metadata = true` pins), so the condition is met.
  For the creation assembly, `m_subs` always contains the runtime sub-assembly, so the
  condition is met for every deployable contract regardless of metadata settings.
- Origin commit: `17cac588d053`, "Replace safety stop by invalid", author Leonardo Alt,
  2018-08-14 (replaced an earlier appended `STOP` sentinel).
- Version survey by direct source inspection: the sentinel block is absent at 0.4.25/0.4.26 and
  present from 0.5.0 through 0.8.39 and current development head — i.e., every modern Solidity
  version emits it.
- Official Solidity documentation describes the CBOR trailer and the `appendCBOR` /
  `--no-cbor-metadata` opt-outs but never mentions the INVALID sentinel; no issue report or
  discussion proposing its removal was found.

**Task 4C conclusion (verbatim finding): C — No justified alternative has been established.
Retain the current compiler output and return to the explicit decision about the two documented
sentinels.** No alternative (optimizer, `via_ir`, EVM target, metadata opt-out, compiler version)
removes both sentinels while preserving every approved configuration pin; the only plausible
partial outcome (disabling CBOR metadata) plausibly removes at most the runtime sentinel by
hypothesis, cannot remove the creation sentinel, changes two approved pins, and weakens exact-match
verification tooling.

## 3. Approval record — exact scope (APPROVED, Task 4G)

The project owner has **explicitly approved** the following two findings and NOTHING else. This
approval applies **only** to these exact bytecode artifacts (identified by whole-bytecode SHA-256)
at exactly these offsets:

| Bytecode | SHA-256 (exact bytes, 0x-prefix excluded) | Size | Offset | Opcode |
|----------|--------------------------------------------|-----:|-------:|--------|
| Creation bytecode | `c34803fbb95b547f04a460270d1396f01fb4d73da70ed825a34522f0d5220657` | 817 bytes | 49 | 0xFE (INVALID) |
| Runtime bytecode | `429595a475db2cb8661a2e2cf0b2bcb7360be8e4b485f51045569a0235e789fd` | 767 bytes | 713 | 0xFE (INVALID) |

Any future approval would apply **only** to:

- These two exact SHA-256 byte sequences (whole-bytecode hashes, as recorded in Task 4B),
- At exactly the two listed offsets,
- For exactly the opcode value 0xFE (INVALID),
- On the basis of the Task 4B findings, the Task 4C compiler-source investigation, and the
  Task 4F elimination investigation documented below.

**Explicit non-scope of this approval.**

1. Does NOT approve, exempt, or cover any other INVALID occurrence — at any other offset, in any
   other bytecode, in any future compilation, or at a changed offset in a recompiled artifact.
   **Any changed bytecode hash, changed offset, or additional INVALID instruction requires a new
   investigation and explicit project-owner approval.**
2. Does NOT authorize different bytecode — any recompilation (source change, config change,
   compiler change, or toolchain change) produces new hashes and voids this approval entirely;
   the new artifacts require a fresh, independent inspection before acceptance.
3. Does NOT weaken, alter, or supersede the inspector. `scripts/disasm.js` must remain unchanged.
   Its instruction-boundary INVALID detection must continue operating and reporting: the inspector
   **rejects all other unexpected INVALID instructions** — every 0xFE at an instruction boundary
   other than the two approved instances above remains a finding that blocks final acceptance
   unless it receives its own explicit, narrow approval. Position alone is never grounds for an
   automatic exemption.
4. Does NOT authorize deployment, network contact, or Stage 3B work by itself. **This approval is
   an acceptance of two documented compiler artifacts; it is not deployment authorization.**

## 4. Evidence limitations (relevant to any future approval decision)

- Task 4B's unreachability analysis was static analysis only: instruction boundary decoding,
  JUMPDEST inventory, static jump resolution, pushed-constant scanning, contextual ADD analysis,
  and sequential-flow reasoning. **It was not formal symbolic execution over adversarial stack
  inputs, and no mathematical proof of unreachability is claimed.** Any future approval would
  rest on this evidence class plus the Task 4C compiler-source explanation — both support, but
  do not formally prove, that the two sentinels are unreachable in the recorded bytes.
- The compiler-source investigation relied on reading published sources, the official
  documentation, and commit history, and on tag-by-tag source inspection across releases; it did
  not compile anything and made no deployment or network contact.

## 5. Task 4D/4E verification record

Verified on 2026-11-22 by recomputation (read-only); re-verified after the Task 4E correction —
see the update note at the end of this section.

| File | SHA-256 | Match to accepted record |
|------|---------|--------------------------|
| `src/EduLedgerAnchor.sol` | `be48f9910dda0cfc7efd76d8131f2d857db427711589bfa4e46ed516ba9f5c70` | VERIFIED unchanged |
| `test/EduLedgerAnchor.t.sol` | `f234d5a31bbbe26b5cde1ae70fa5781481aa2fc0b9b29a24835d5d8aa49528c0` | VERIFIED unchanged |
| `scripts/disasm.js` | `a6d0d38437712549e0e7c9d03ecd6e5e6ba22194814630da1dad2a7d8949a1cc` | VERIFIED unchanged |
| `foundry.toml` (all 7 pins intact) | `e1ed09f7a530a06c9ec08e4292c3f1e57c5ee0ba02da8d50d1630941d756ef25` | VERIFIED unchanged |
| `out/EduLedgerAnchor.sol/EduLedgerAnchor.json` (artifact file) | `fc7b1fd3964da1686604b81cbc4b1c378aabaf9f0772adf4db7b7438fba44b9c` | unchanged (bytecode re-derived below) |

Bytecode re-derived from the artifact JSON at closure time (independent of the hash record above):

- Creation: 817 bytes, SHA-256 `c34803fbb95b547f04a460270d1396f01fb4d73da70ed825a34522f0d5220657`
  — matches the approved hash. Byte-level checks: `creation[48] = 0xF3` (RETURN),
  `creation[49] = 0xFE` (INVALID).
- Runtime: 767 bytes, SHA-256 `429595a475db2cb8661a2e2cf0b2bcb7360be8e4b485f51045569a0235e789fd`
  — matches the approved hash. Byte-level checks: `runtime[712] = 0x56` (JUMP),
  `runtime[713] = 0xFE` (INVALID).

The byte sequences, offsets, and opcode values in the proposed Section 3 scope were therefore
confirmed present, and unchanged, at verification time. No other files in either EduLedger
workspace were created or modified by Task 4D beyond this document (and by Task 4E, which edited
only this document).

**Task 4E update note (2026-11-22):** after the Task 4E correction, the four protected project
files and the two bytecode hashes were re-verified unchanged (recomputation, read-only), and
every unsupported authorization claim in earlier revisions of this document was removed or
reworded to PENDING EXPLICIT PROJECT OWNER APPROVAL (see Section 8), pending the Task 4G approval
recorded in Section 9.

## 6. Evidence locations and known limitations

- The Task 4B and Task 4C reports were delivered as conversation reports and are not stored as
  workspace files. The authoritative copies live in this project's Claude Code session transcript
  (`C:\Users\ejsal\.claude\projects\C--Users-ejsal\ea4b9f75-e1ab-498b-b525-489ec18edb26.jsonl`).
- The Stage 3A plan (Revision 11, corrected) is stored at
  `C:\Users\ejsal\AppData\Local\Temp\revision11-corrected.md` — a temporary directory that may
  be cleared by the operating system; the plan has no durable workspace copy.
- If these records need to survive long-term, they should be copied into durable project
  storage; this document deliberately consolidates the load-bearing facts (verdict, findings,
  compiler explanation, hashes, approved scope, limitations, verification) so the record stands
  on its own.

## 7. Status

- Task 4B: technically investigated; Verdict B — Investigation required — **resolved by the
  project owner's explicit Task 4G approval of the two exact findings in Section 3**.
- Task 4C: CLOSED as Conclusion C (no justified alternative; retain current compiler output).
  Complete.
- Task 4F: CLOSED as Verdict D (no safe elimination established; retain current compiler
  output). Complete.
- Task 4D/4E: documentation created and corrected (this record); Task 4G records the explicit
  owner approval in Section 3. Verification complete.
- Inspector INVALID policy: PRESERVED without modification. The inspector **rejects all other
  unexpected INVALID instructions**: every 0xFE at an instruction boundary other than the two
  approved instances blocks final acceptance until it receives its own explicit, narrow
  project-owner approval. Position alone is never grounds for an automatic exemption.
- The two-bytecode artifact set identified in Section 3 is the **approved** artifact set, under
  the narrow exception recorded there. Any changed hash, offset, or additional INVALID
  instruction voids the exception and requires a new investigation and explicit approval.

## 8. Task 4E correction record (2026-11-22)

Task 4E corrected this document's authorization wording. In earlier revisions, Sections 3, 4,
5, and 7 stated — incorrectly — that the project owner had explicitly approved the two sentinel
findings and that Task 4B was closed through that approval. Those statements were wrong: a
request for approval and the execution of Task 4D did not constitute approval. No such approval
has been granted. All such claims have been replaced with
**PENDING EXPLICIT PROJECT OWNER APPROVAL**, and this section records the correction. The
technical findings, hashes, compiler-source explanation, evidence-limitation statement, and the
requirement to preserve strict INVALID detection are unchanged by Task 4E.

## 9. Task 4G — explicit owner approval record (2026-11-22)

The project owner has **explicitly approved** the two exact findings listed in Section 3:

- Runtime bytecode, offset 713, opcode 0xFE, artifact SHA-256
  `429595a475db2cb8661a2e2cf0b2bcb7360be8e4b485f51045569a0235e789fd`.
- Creation bytecode, offset 49, opcode 0xFE, artifact SHA-256
  `c34803fbb95b547f04a460270d1396f01fb4d73da70ed825a34522f0d5220657`.

Basis relied upon: the Task 4B byte-level findings, the Task 4C compiler-source investigation
(sentinel emission condition in `Assembly::assembleLegacy()`, origin commit `17cac588d053`,
version survey), and the Task 4F elimination investigation (verdict D — no safe elimination).

Scope and conditions of this approval:

1. **Narrow exceptions only.** The approval covers exactly the two findings above — no other
   offset, no other bytecode, no other opcode, no future compilation.
2. **Changed bytecode voids the exception.** Any changed bytecode hash, changed offset, different
   artifact, or any additional INVALID instruction requires a new investigation and explicit
   project-owner approval.
3. **The inspector rejects all other unexpected INVALID instructions.** Its instruction-boundary
   detection and fail-closed policy are unchanged and must remain unchanged. The two approved
   instances are recorded exceptions to final acceptance, not changes to the inspector.
4. **Not deployment authorization.** This approval accepts two documented compiler artifacts; it
   does not authorize deploying the contract, contacting any network, or starting Stage 3B.
