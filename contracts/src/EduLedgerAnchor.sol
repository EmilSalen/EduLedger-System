// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

contract EduLedgerAnchor {
    address public immutable anchorAuthority;

    /// root => block.timestamp of the anchoring block, stored as uint64.
    /// ZERO MEANS "NEVER ANCHORED". The sentinel rests on two separate
    /// conditions, treated differently:
    ///   (a) Overflow — ENFORCED, not assumed: anchorRoot reverts with
    ///       TimestampOutOfRange before any conversion if block.timestamp
    ///       exceeds type(uint64).max. Silent truncation is impossible;
    ///       a stored value is provably in [0, 2^64-1].
    ///   (b) Nonzero — an ASSUMPTION, backed by protocol reasoning: a real
    ///       block's timestamp is a Unix-epoch second (Ethereum genesis
    ///       itself was 1,438,269,973; on Base, OP-stack timestamps derive
    ///       from the L1 origin block, likewise nonzero). Only a block
    ///       stamped 0 — impossible for any real block — could collide
    ///       with the sentinel.
    mapping(bytes32 => uint64) public anchoredAt;

    error NotAuthority(address caller);
    error EmptyRoot();
    error AlreadyAnchored(bytes32 root, uint64 anchoredAt);
    error TimestampOutOfRange(uint256 timestamp);

    /// Sole historical source of anchored roots. `root` is indexed (log
    /// topic) for filterable discovery.
    event RootAnchored(bytes32 indexed root, uint64 anchoredAt);

    constructor() {
        anchorAuthority = msg.sender;
    }

    /// Check order (unchanged semantics, guard sits exactly where the
    /// conversion previously occurred): authority -> zero root ->
    /// duplicate root -> timestamp range.
    function anchorRoot(bytes32 root) external {
        if (msg.sender != anchorAuthority) revert NotAuthority(msg.sender);
        if (root == bytes32(0)) revert EmptyRoot();
        if (anchoredAt[root] != 0) revert AlreadyAnchored(root, anchoredAt[root]);
        uint256 raw = block.timestamp;
        if (raw > type(uint64).max) revert TimestampOutOfRange(raw);
        uint64 ts = uint64(raw);
        anchoredAt[root] = ts;
        emit RootAnchored(root, ts);
    }

    function isAnchored(bytes32 root) external view returns (bool) {
        return anchoredAt[root] != 0;
    }

    function anchoredTimestamp(bytes32 root) external view returns (uint64) {
        return anchoredAt[root];
    }
}
