// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {EduLedgerAnchor} from "../src/EduLedgerAnchor.sol";

/* ==========================================================================
   Category A — Contract storage/acceptance (EduLedgerAnchorTest)
   27 tests in Groups A1–A7, per the approved Stage 3A plan Section 5.
   No assertion-count promises are made here; this file implements exactly
   the approved named tests, one function per approved name.
   ========================================================================== */
contract EduLedgerAnchorTest is Test {
    EduLedgerAnchor internal anchor;

    /// Canonical test root. Distinct from zero and from the Stage 2 vector
    /// roots so every assertion is unambiguous.
    bytes32 constant ROOT_A = bytes32(uint256(0xA110000000000000000000000000000000000000000000000000000000000001));

    address internal authority;
    address internal stranger = makeAddr("stranger");

    function setUp() public {
        authority = address(this);
        anchor = new EduLedgerAnchor();
    }

    /* ------------------------------------------------------------------
       Group A1 — Deployment
       ------------------------------------------------------------------ */

    /// The immutable authority is the deployer (constructor msg.sender).
    function test_Deployment_SetsAuthorityToDeployer() public view {
        assertEq(anchor.anchorAuthority(), authority);
    }

    /// Fresh deployment: no root is anchored; every read reports empty.
    function test_Deployment_StateStartsEmpty() public view {
        bytes32 probe = keccak256("state-emptiness-probe");
        assertFalse(anchor.isAnchored(probe));
        assertEq(anchor.anchoredTimestamp(probe), 0);
    }

    /* ------------------------------------------------------------------
       Group A2 — Authorized anchoring
       ------------------------------------------------------------------ */

    /// The single authority anchors a nonzero root without reverting.
    function test_AnchorRoot_ByAuthority_Succeeds() public {
        anchor.anchorRoot(ROOT_A);
        assertTrue(anchor.isAnchored(ROOT_A));
    }

    /// Anchoring emits exactly one RootAnchored with the root and timestamp.
    function test_AnchorRoot_EmitsRootAnchoredEvent() public {
        vm.warp(1_700_000_000);
        vm.expectEmit(true, true, true, true, address(anchor));
        emit EduLedgerAnchor.RootAnchored(ROOT_A, 1_700_000_000);
        anchor.anchorRoot(ROOT_A);
    }

    /// Distinct roots keep anchoring after earlier successes.
    function test_AnchorRoot_SecondDistinctRoot_Succeeds() public {
        anchor.anchorRoot(ROOT_A);
        bytes32 other = keccak256("second-distinct-root");
        assertTrue(other != ROOT_A);
        anchor.anchorRoot(other);
        assertTrue(anchor.isAnchored(ROOT_A));
        assertTrue(anchor.isAnchored(other));
    }

    /// Root values at the domain edges are accepted bytes32 values.
    bytes32 constant ROOT_MIN = bytes32(0);
    bytes32 constant ROOT_MAX = bytes32(type(uint256).max);

    function test_AnchorRoot_AcceptsBoundaryValues() public {
        bytes32 nonzeroMin = bytes32(uint256(1)); // bytes32(0) itself is rejected (A5)
        anchor.anchorRoot(nonzeroMin);
        anchor.anchorRoot(ROOT_MAX);
    }

    /// Storage/acceptance only (plan Section 6-A): the contract records the
    /// six approved Stage 2 roots as plain bytes32 values. This proves the
    /// contract accepts and stores them unchanged; algorithm compatibility
    /// is proven independently in Category B.
    uint256 constant N_VECTOR_ROOTS = 6;

    function approvedStage2Root(uint256 i) internal pure returns (bytes32) {
        if (i == 0) return 0xdc60a16151704b43799dc8ac97a4525d1da9765040b24f463168331d1e3ea26f;
        if (i == 1) return 0x79b19764c1ccc8b011b7e4854a3574a9bcefeba1d88bbd725a25731cb35111b5;
        if (i == 2) return 0x26dd68655165cf0c3d89f5f83a2f9330541f3f4cd6e8db96da821343d234ba10;
        if (i == 3) return 0x0edcdc79a0e7ad9b814b7357f5e52f9257ea6efcf6a70c0468359148ae20ea26;
        if (i == 4) return 0x170390c3d38be13e6e9e6ac36b8f852fec54e485fd7ee1500f6bb7a1aae02c3d;
        if (i == 5) return 0xc1172931dd0d0bdf6e4840dcedd754c8ef37a841910c5213a96fb50b16498364;
        revert("index out of range");
    }

    function test_AnchorRoot_AcceptsApprovedStage2Vectors() public {
        for (uint256 i = 0; i < N_VECTOR_ROOTS; i++) {
            bytes32 v = approvedStage2Root(i);
            assertFalse(anchor.isAnchored(v));
            anchor.anchorRoot(v);
            assertTrue(anchor.isAnchored(v));
            assertEq(anchor.anchoredTimestamp(v), block.timestamp);
        }
    }

    /* ------------------------------------------------------------------
       Group A3 — Unauthorized submissions
       ------------------------------------------------------------------ */

    /// A non-authority address is rejected with the typed error.
    function test_AnchorRoot_ByNonAuthority_RevertsNotAuthority() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EduLedgerAnchor.NotAuthority.selector, stranger));
        anchor.anchorRoot(ROOT_A);
    }

    /// The zero address is also an ordinary non-authority caller.
    function test_AnchorRoot_ByZeroAddress_RevertsNotAuthority() public {
        vm.prank(address(0));
        vm.expectRevert(abi.encodeWithSelector(EduLedgerAnchor.NotAuthority.selector, address(0)));
        anchor.anchorRoot(ROOT_A);
    }

    /// A rejected call must not write any state.
    function test_UnauthorizedCall_LeavesStateUnchanged() public {
        vm.prank(stranger);
        vm.expectRevert();
        anchor.anchorRoot(ROOT_A);
        assertFalse(anchor.isAnchored(ROOT_A));
        assertEq(anchor.anchoredTimestamp(ROOT_A), 0);
    }

    /// The authority check reads before the duplicate check: even an
    /// already-anchored root yields NotAuthority, not AlreadyAnchored.
    function test_UnauthorizedCall_PrecedesDuplicateCheck() public {
        anchor.anchorRoot(ROOT_A);
        assertTrue(anchor.isAnchored(ROOT_A));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EduLedgerAnchor.NotAuthority.selector, stranger));
        anchor.anchorRoot(ROOT_A);
    }

    /// A rejected call emits nothing.
    function test_UnauthorizedCall_EmitsNoEvent() public {
        vm.recordLogs();
        vm.prank(stranger);
        vm.expectRevert();
        anchor.anchorRoot(ROOT_A);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    /* ------------------------------------------------------------------
       Group A4 — Duplicates
       ------------------------------------------------------------------ */

    /// Re-anchoring an existing root reverts AlreadyAnchored carrying the
    /// original stored timestamp.
    function test_Duplicate_RevertsAlreadyAnchoredWithOriginalTimestamp() public {
        vm.warp(1_700_000_100);
        anchor.anchorRoot(ROOT_A);
        assertEq(anchor.anchoredTimestamp(ROOT_A), 1_700_000_100);

        vm.warp(1_700_000_200); // later block must not overwrite the record
        vm.expectRevert(abi.encodeWithSelector(EduLedgerAnchor.AlreadyAnchored.selector, ROOT_A, uint64(1_700_000_100)));
        anchor.anchorRoot(ROOT_A);
    }

    /// A rejected duplicate writes nothing and cannot shift the stored time.
    function test_DuplicateAttempt_LeavesStateUnchanged() public {
        vm.warp(1_700_000_100);
        anchor.anchorRoot(ROOT_A);
        vm.warp(1_700_000_200);
        vm.expectRevert();
        anchor.anchorRoot(ROOT_A);
        assertEq(anchor.anchoredTimestamp(ROOT_A), 1_700_000_100);
    }

    /// A rejected duplicate emits nothing.
    function test_DuplicateAttempt_EmitsNoEvent() public {
        anchor.anchorRoot(ROOT_A);
        vm.recordLogs();
        vm.expectRevert();
        anchor.anchorRoot(ROOT_A);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    /// Duplicate rejection is not an ordering accident: it persists after
    /// other roots have been anchored in between.
    function test_Duplicate_AfterOtherRoots_StillReverts() public {
        anchor.anchorRoot(ROOT_A);
        for (uint256 i = 1; i <= 5; i++) {
            anchor.anchorRoot(bytes32(i));
        }
        assertTrue(anchor.isAnchored(ROOT_A));
        vm.expectRevert(abi.encodeWithSelector(EduLedgerAnchor.AlreadyAnchored.selector, ROOT_A, uint64(block.timestamp)));
        anchor.anchorRoot(ROOT_A);
    }

    /* ------------------------------------------------------------------
       Group A5 — Zero roots
       ------------------------------------------------------------------ */

    /// bytes32(0) from the authority reverts EmptyRoot.
    function test_AnchorRoot_Zero_ByAuthority_RevertsEmptyRoot() public {
        vm.expectRevert(abi.encodeWithSelector(EduLedgerAnchor.EmptyRoot.selector));
        anchor.anchorRoot(bytes32(0));
    }

    /// A rejected zero-root call writes nothing.
    function test_ZeroRootAttempt_LeavesStateUnchanged() public {
        vm.expectRevert();
        anchor.anchorRoot(bytes32(0));
        assertFalse(anchor.isAnchored(bytes32(0)));
        assertEq(anchor.anchoredTimestamp(bytes32(0)), 0);
    }

    /// The sentinel meaning of zero is preserved: depth-first check.
    function test_ZeroRoot_NeverAppearsAnchored() public {
        anchor.anchorRoot(ROOT_A);
        assertFalse(anchor.isAnchored(bytes32(0)));
        assertEq(anchor.anchoredTimestamp(bytes32(0)), 0);
    }

    /* ------------------------------------------------------------------
       Group A6 — Timestamp behavior, sentinel + boundaries
       ------------------------------------------------------------------ */

    /// A normal timestamp anchors; the stored value is nonzero and equals
    /// the warped block time exactly.
    function test_AnchoredTimestamp_NonzeroAfterAnchor() public {
        vm.warp(1_700_000_000);
        anchor.anchorRoot(ROOT_A);
        assertTrue(anchor.anchoredTimestamp(ROOT_A) != 0);
        assertEq(anchor.anchoredTimestamp(ROOT_A), 1_700_000_000);
    }

    /// The stored timestamp equals the emitted event's anchoredAt.
    function test_AnchoredTimestamp_MatchesEventTimestamp() public {
        vm.warp(1_700_000_042);
        vm.expectEmit(true, true, true, true, address(anchor));
        emit EduLedgerAnchor.RootAnchored(ROOT_A, 1_700_000_042);
        anchor.anchorRoot(ROOT_A);
        assertEq(anchor.anchoredTimestamp(ROOT_A), 1_700_000_042);
    }

    /// Sentinel honesty: untouched root reads 0; anchored root reads nonzero.
    function test_AnchoredTimestamp_SentinelHonestyCheck() public {
        bytes32 untouched = keccak256("untouched-in-sentinel-check");
        assertEq(anchor.anchoredTimestamp(untouched), 0);
        assertFalse(anchor.isAnchored(untouched));
        vm.warp(1_700_000_777);
        anchor.anchorRoot(untouched);
        assertTrue(anchor.anchoredTimestamp(untouched) != 0);
        assertTrue(anchor.isAnchored(untouched));
    }

    /// 2**63 is a large ordinary value, not near the uint64 maximum; stored
    /// exactly and nonzero (the mapping reads back the exact stored uint64).
    function test_AnchoredTimestamp_LargeValue_2To63StoredExactly() public {
        vm.warp(2 ** 63);
        anchor.anchorRoot(ROOT_A);
        assertEq(anchor.anchoredTimestamp(ROOT_A), uint64(2 ** 63));
        assertTrue(anchor.anchoredTimestamp(ROOT_A) != 0);
    }

    /// The exact upper boundary is Accepted: vm.warp(type(uint64).max) and
    /// the stored value is exactly type(uint64).max.
    function test_AnchorRoot_AtUint64MaxTimestamp_AcceptedAndStored() public {
        vm.warp(type(uint64).max);
        anchor.anchorRoot(ROOT_A);
        assertEq(anchor.anchoredTimestamp(ROOT_A), type(uint64).max);
        assertEq(uint256(anchor.anchoredTimestamp(ROOT_A)), uint256(type(uint64).max));
        assertTrue(anchor.anchoredTimestamp(ROOT_A) != 0);
    }

    /// One past the maximum is rejected with TimestampOutOfRange carrying
    /// the offending raw value 2**64 (uint256(type(uint64).max) + 1), and
    /// the contract state is unchanged afterward.
    function test_AnchorRoot_BeyondUint64Max_RevertsTimestampOutOfRange() public {
        uint256 beyond = uint256(type(uint64).max) + 1; // 18446744073709551616 in uint256
        vm.warp(beyond);
        vm.expectRevert(
            abi.encodeWithSelector(EduLedgerAnchor.TimestampOutOfRange.selector, uint256(type(uint64).max) + 1)
        );
        anchor.anchorRoot(ROOT_A);
        assertFalse(anchor.isAnchored(ROOT_A));
        assertEq(anchor.anchoredTimestamp(ROOT_A), 0);
    }

    /// A rejected out-of-range anchoring emits nothing.
    function test_AnchorRoot_BeyondUint64Max_EmitsNoEvent() public {
        vm.warp(uint256(type(uint64).max) + 1);
        vm.recordLogs();
        vm.expectRevert();
        anchor.anchorRoot(ROOT_A);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    /* ------------------------------------------------------------------
       Group A7 — Ordinary value-transfer rejection
       ------------------------------------------------------------------ */

    /// No payable surface of any kind: an ordinary value transfer to the
    /// contract reverts. The transfer carries empty calldata (no function);
    /// the contract has no receive() and no fallback(), so ETH-receiving
    /// calls revert. (Clean form only; no helper-contract gymnastics, and
    /// no selfdestruct anywhere in this file — forced ETH is prose-only.)
    function test_PlainTransfer_Reverts() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok, bytes memory ret) = address(anchor).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(ret.length, 0, "revert data expected: no receive/fallback");
        // nothing anchored; no ETH accepted
        assertFalse(anchor.isAnchored(ROOT_A));
        assertEq(address(anchor).balance, 0);
    }
}

/* ==========================================================================
   Category B — Independent Merkle v2 compatibility (MerkleV2CompatTest)
   6 tests in Groups B1–B2, per the approved Stage 3A plan Section 5.
   Fold rules (identical to the approved Stage 2 Merkle v2 spec):
     - SHA-256 via the Solidity builtin (precompile 0x02) — never keccak256.
     - leaf   = sha256(0x00 || raw_payload_hash_bytes)
     - parent = sha256(0x01 || left_32_bytes || right_32_bytes)
     - unpaired final node is promoted unchanged — never duplicated,
       padded, or re-hashed.
   The implementation below is written independently inside the test file;
   the production contract stores roots but calculates none of them.
   ========================================================================== */
contract MerkleV2CompatTest is Test {
    uint256 constant N_SOURCES = 8;

    /// source(n) = SHA256(ASCII "eduledger-leaf-" ++ decimal(n)); computed
    /// in code, exactly as the approved Stage 2 suite derives them (no
    /// transcribed source constants — only the six roots are hard-coded).
    function source(uint256 n) internal pure returns (bytes32) {
        return sha256(bytes(string.concat("eduledger-leaf-", _u2s(n))));
    }

    function _u2s(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        uint256 digits = 1;
        for (uint256 t = v; t >= 10; t /= 10) digits++;
        bytes memory buf = new bytes(digits);
        for (uint256 i = digits; i > 0; i--) {
            buf[i - 1] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
        return string(buf);
    }

    /// Approved Stage 2 root vectors (Revision 19 vector block), diff-verified
    /// at transcription against scripts/test-hashing.js APPROVED_ROOTS.
    function approvedRoot(uint256 n) internal pure returns (bytes32) {
        if (n == 1) return 0xdc60a16151704b43799dc8ac97a4525d1da9765040b24f463168331d1e3ea26f;
        if (n == 2) return 0x79b19764c1ccc8b011b7e4854a3574a9bcefeba1d88bbd725a25731cb35111b5;
        if (n == 3) return 0x26dd68655165cf0c3d89f5f83a2f9330541f3f4cd6e8db96da821343d234ba10;
        if (n == 4) return 0x0edcdc79a0e7ad9b814b7357f5e52f9257ea6efcf6a70c0468359148ae20ea26;
        if (n == 5) return 0x170390c3d38be13e6e9e6ac36b8f852fec54e485fd7ee1500f6bb7a1aae02c3d;
        if (n == 8) return 0xc1172931dd0d0bdf6e4840dcedd754c8ef37a841910c5213a96fb50b16498364;
        revert("no approved vector for this leaf count");
    }

    /// Independent Merkle v2 implementation (leaf prefix 0x00, parent prefix
    /// 0x01, promotion of an unpaired final node — never duplicated).
    function merkleRootV2(bytes32[] memory leaves) internal pure returns (bytes32) {
        require(leaves.length > 0, "empty");
        bytes32[] memory level = new bytes32[](leaves.length);
        for (uint256 i = 0; i < leaves.length; i++) {
            level[i] = sha256(abi.encodePacked(hex"00", leaves[i]));
        }
        while (level.length > 1) {
            uint256 pairs = (level.length + 1) / 2;
            bytes32[] memory next = new bytes32[](pairs);
            for (uint256 i = 0; i < pairs; i++) {
                uint256 j = 2 * i;
                if (j + 1 == level.length) {
                    next[i] = level[j]; // promote unpaired final node unchanged
                } else {
                    next[i] = sha256(abi.encodePacked(hex"01", level[j], level[j + 1]));
                }
            }
            level = next;
        }
        return level[0];
    }

    /// Duplicate-last (Bitcoin) fold — negative control only; this fold must
    /// NOT reproduce the approved vectors.
    function merkleRootDuplicateLast(bytes32[] memory leaves) internal pure returns (bytes32) {
        require(leaves.length > 0, "empty");
        bytes32[] memory level = new bytes32[](leaves.length);
        for (uint256 i = 0; i < leaves.length; i++) {
            level[i] = sha256(abi.encodePacked(hex"00", leaves[i]));
        }
        while (level.length > 1) {
            uint256 pairs = (level.length + 1) / 2;
            bytes32[] memory next = new bytes32[](pairs);
            for (uint256 i = 0; i < pairs; i++) {
                uint256 j = 2 * i;
                bytes32 left = level[j];
                bytes32 right = (j + 1 < level.length) ? level[j + 1] : left; // duplicate
                next[i] = sha256(abi.encodePacked(hex"01", left, right));
            }
            level = next;
        }
        return level[0];
    }

    function _sources(uint256 n) private pure returns (bytes32[] memory) {
        bytes32[] memory s = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) {
            s[i] = source(i + 1);
        }
        return s;
    }

    /* ------------------------------------------------------------------
       Group B1 — Independent source-hash recomputation
       ------------------------------------------------------------------ */

    /// Recompute source(1..8) in Solidity with the SHA-256 precompile and
    /// compare against the approved constants (hex, ASCII digits).
    function test_SourceHashes_MatchApprovedConstants() public pure {
        assertEq(
            source(1),
            0x5274f082020f6ee0904a7ff0665cae4d2476128d3e82d11a6e898ebc67ac0da0
        );
        assertEq(
            source(2),
            0x35f47e507e338a0b2870b175dff4d920a0c79173ded8b9129adbd1788ad49e7a
        );
        assertEq(
            source(3),
            0x6a4be6b83d07301456b1378b4317a7a194d73425c3f8865740336bfab5f765df
        );
        assertEq(
            source(4),
            0xb9d6747e92191a4dd808a27e18fdfe237aa69a8d924e679c367ec56741a63727
        );
        assertEq(
            source(5),
            0x3d8e0d3a172880672f40c9cbda0b2f792a58af43dae95306db9e05970faa8bc4
        );
        assertEq(
            source(6),
            0xa8f60014ebefc85d8f04c240d6dd38953221120c53c9f68c2c08482a6bffb6f5
        );
        assertEq(
            source(7),
            0x40a71a63f35305665d19ece312f9be421eb83a8ebcc022ff60d5760936f572d2
        );
        assertEq(
            source(8),
            0x611bbcfb4dd4998aaa234e085735bbb522cf9939941117ec7a1b32d983af50fb
        );
    }

    /* ------------------------------------------------------------------
       Group B2 — Independent root recomputation vs. approved vectors
       ------------------------------------------------------------------ */

    /// One leaf: the root is the domain-separated leaf hash itself.
    function test_RootOf1Leaf_MatchApproved() public pure {
        bytes32[] memory s = _sources(1);
        assertEq(merkleRootV2(s), approvedRoot(1));
    }

    /// Two and three leaves: 3 pins the promotion rule (unpaired final node).
    function test_RootsOf2And3Leaves_MatchApproved() public pure {
        assertEq(merkleRootV2(_sources(2)), approvedRoot(2));
        assertEq(merkleRootV2(_sources(3)), approvedRoot(3));
    }

    /// Four and five leaves: 5 pins promotion one level deeper.
    function test_RootsOf4And5Leaves_MatchApproved() public pure {
        assertEq(merkleRootV2(_sources(4)), approvedRoot(4));
        assertEq(merkleRootV2(_sources(5)), approvedRoot(5));
    }

    /// Eight leaves: balanced multi-level tree, no promotion case.
    function test_RootOf8Leaves_MatchApproved() public pure {
        assertEq(merkleRootV2(_sources(8)), approvedRoot(8));
    }

    /// Negative control: duplicating the unpaired final node (Bitcoin's
    /// convention) must NOT reproduce the approved roots wherever the two
    /// folds can differ structurally. Verified against the approved set:
    /// at n = 3 and n = 5 the duplicate-last fold produces a different root
    /// (this is exactly what makes the vectors prove promotion); at n = 1,
    /// 2, 4, 8 no unpaired node is ever folded in these trees, so both
    /// conventions coincide there and cannot distinguish anything.
    function test_DuplicateLastControl_DiffersFromApproved() public pure {
        bytes32[] memory s3 = _sources(3);
        assertFalse(merkleRootDuplicateLast(s3) == approvedRoot(3));
        bytes32[] memory s5 = _sources(5);
        assertFalse(merkleRootDuplicateLast(s5) == approvedRoot(5));
    }
}
