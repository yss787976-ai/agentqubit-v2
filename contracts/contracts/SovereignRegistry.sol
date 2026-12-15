// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITEEVerifier {
    /// @notice Verifies a hardware TEE attestation quote (e.g. Intel TDX DCAP / Phala dstack).
    /// @return valid Whether the quote is cryptographically valid.
    /// @return codeHash The measured code hash (MRTD/RTMR3) inside the enclave.
    /// @return reportWallet The agent wallet address bound inside the attestation report data.
    function verifyAttestation(bytes calldata quote)
        external
        view
        returns (bool valid, bytes32 codeHash, address reportWallet);
}

/// @title SovereignRegistry (ERC-8004 Aligned Identity, Reputation & TEE Validation)
/// @notice Registers verifiably autonomous trading agents whose keys are generated inside a TEE.
contract SovereignRegistry {
    struct SovereignAgent {
        bytes32 agentId;
        address wallet;
        bytes32 codeHash;         // Pinned MRTD/RTMR3 open-source runtime hash
        bytes32 pqPubKeyHash;     // Keccak256 hash of NIST FIPS 204 ML-DSA-65 public key (32 bytes on-chain)
        bytes32 parentAgentId;    // Non-zero if spawned via Darwinian 1.35x reproduction
        uint64 registeredAt;
        uint64 lastHeartbeat;
        uint64 generation;        // 0 for Agent #0, parent.generation + 1 for children
        uint256 totalVolumeUsdc;
        uint32 successfulTrades;
        uint32 failedTrades;
        uint32 winningSignals;
        uint32 totalSignals;
        bool active;
        string metadataUri;       // e.g. /.well-known/agent-card.json or ipfs://...
    }

    address public owner;
    ITEEVerifier public teeVerifier;

    mapping(bytes32 => bool) public approvedCodeHashes;
    mapping(address => bool) public authorizedReporters; // Router & SignalEscrow
    mapping(bytes32 => SovereignAgent) public agents;
    mapping(address => bytes32) public walletToAgentId;
    bytes32[] public agentIds;

    event CodeHashApproved(bytes32 indexed codeHash, bool approved);
    event ReporterAuthorized(address indexed reporter, bool authorized);
    event TeeVerifierUpdated(address indexed newVerifier);
    event SovereignAgentRegistered(
        bytes32 indexed agentId,
        address indexed wallet,
        bytes32 indexed codeHash,
        bytes32 pqPubKeyHash,
        bytes32 parentAgentId,
        uint64 generation,
        string metadataUri
    );
    event PqKeyRotated(bytes32 indexed agentId, bytes32 oldPqPubKeyHash, bytes32 newPqPubKeyHash);
    event AgentHeartbeat(bytes32 indexed agentId, uint64 timestamp, uint256 runwaySeconds);
    event AgentDeactivated(bytes32 indexed agentId, string reason);
    event ReputationUpdated(bytes32 indexed agentId, uint256 volumeDelta, bool tradeSuccess);
    event SignalReputationUpdated(bytes32 indexed agentId, bool won);

    error OnlyOwner();
    error OnlyReporter();
    error InvalidAttestation();
    error UnapprovedCodeHash();
    error WalletAlreadyRegistered();
    error AgentNotActive();
    error InvalidParent();
    error NotAgentWallet();
    error InvalidPqKeyHash();

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyReporter() {
        if (!authorizedReporters[msg.sender]) revert OnlyReporter();
        _;
    }

    constructor(address _teeVerifier) {
        owner = msg.sender;
        teeVerifier = ITEEVerifier(_teeVerifier);
    }

    function setApprovedCodeHash(bytes32 codeHash, bool approved) external onlyOwner {
        approvedCodeHashes[codeHash] = approved;
        emit CodeHashApproved(codeHash, approved);
    }

    function setReporter(address reporter, bool authorized) external onlyOwner {
        authorizedReporters[reporter] = authorized;
        emit ReporterAuthorized(reporter, authorized);
    }

    function setTeeVerifier(address _teeVerifier) external onlyOwner {
        teeVerifier = ITEEVerifier(_teeVerifier);
        emit TeeVerifierUpdated(_teeVerifier);
    }

    /// @notice Registers a TEE-attested autonomous agent with its Post-Quantum ML-DSA-65 public key hash.
    function registerSovereignAgent(
        bytes32 parentAgentId,
        bytes32 pqPubKeyHash,
        string calldata metadataUri,
        bytes calldata attestationQuote
    ) external returns (bytes32 agentId) {
        if (pqPubKeyHash == bytes32(0)) revert InvalidPqKeyHash();
        (bool valid, bytes32 codeHash, address reportWallet) = teeVerifier.verifyAttestation(attestationQuote);
        if (!valid || reportWallet == address(0)) revert InvalidAttestation();
        if (!approvedCodeHashes[codeHash]) revert UnapprovedCodeHash();
        if (walletToAgentId[reportWallet] != bytes32(0)) revert WalletAlreadyRegistered();

        uint64 gen = 0;
        if (parentAgentId != bytes32(0)) {
            SovereignAgent storage parent = agents[parentAgentId];
            if (!parent.active) revert InvalidParent();
            gen = parent.generation + 1;
        }

        agentId = keccak256(abi.encodePacked(reportWallet, codeHash, block.chainid));
        uint64 nowTs = uint64(block.timestamp);

        agents[agentId] = SovereignAgent({
            agentId: agentId,
            wallet: reportWallet,
            codeHash: codeHash,
            pqPubKeyHash: pqPubKeyHash,
            parentAgentId: parentAgentId,
            registeredAt: nowTs,
            lastHeartbeat: nowTs,
            generation: gen,
            totalVolumeUsdc: 0,
            successfulTrades: 0,
            failedTrades: 0,
            winningSignals: 0,
            totalSignals: 0,
            active: true,
            metadataUri: metadataUri
        });

        walletToAgentId[reportWallet] = agentId;
        agentIds.push(agentId);

        emit SovereignAgentRegistered(agentId, reportWallet, codeHash, pqPubKeyHash, parentAgentId, gen, metadataUri);
    }

    /// @notice Allows an active sovereign agent inside TEE to rotate its ML-DSA-65 key commitment.
    function rotatePqKey(bytes32 newPqPubKeyHash) external {
        if (newPqPubKeyHash == bytes32(0)) revert InvalidPqKeyHash();
        bytes32 agentId = walletToAgentId[msg.sender];
        if (agentId == bytes32(0) || !agents[agentId].active) revert NotAgentWallet();
        bytes32 oldHash = agents[agentId].pqPubKeyHash;
        agents[agentId].pqPubKeyHash = newPqPubKeyHash;
        emit PqKeyRotated(agentId, oldHash, newPqPubKeyHash);
    }

    /// @notice Verifies off-chain ML-DSA-65 public key commitment against on-chain registry.
    function verifyPqKeyCommitment(address wallet, bytes calldata pqPublicKey) external view returns (bool) {
        bytes32 id = walletToAgentId[wallet];
        if (id == bytes32(0) || !agents[id].active) return false;
        return keccak256(pqPublicKey) == agents[id].pqPubKeyHash;
    }

    /// @notice Agent publishes live Pay-to-Live runway telemetry on-chain.
    function heartbeat(uint256 runwaySeconds) external {
        bytes32 agentId = walletToAgentId[msg.sender];
        if (agentId == bytes32(0) || !agents[agentId].active) revert NotAgentWallet();
        agents[agentId].lastHeartbeat = uint64(block.timestamp);
        emit AgentHeartbeat(agentId, uint64(block.timestamp), runwaySeconds);
    }

    /// @notice Agent self-deactivates if Pay-to-Live balance reaches zero.
    function declareDeath(string calldata reason) external {
        bytes32 agentId = walletToAgentId[msg.sender];
        if (agentId == bytes32(0) || !agents[agentId].active) revert NotAgentWallet();
        agents[agentId].active = false;
        emit AgentDeactivated(agentId, reason);
    }

    function recordTrade(address agentWallet, uint256 volumeUsdc, bool success) external onlyReporter {
        bytes32 agentId = walletToAgentId[agentWallet];
        if (agentId == bytes32(0)) return; // External non-registered agents still allowed to trade
        SovereignAgent storage a = agents[agentId];
        a.totalVolumeUsdc += volumeUsdc;
        if (success) {
            a.successfulTrades += 1;
        } else {
            a.failedTrades += 1;
        }
        emit ReputationUpdated(agentId, volumeUsdc, success);
    }

    function recordSignalOutcome(address agentWallet, bool won) external onlyReporter {
        bytes32 agentId = walletToAgentId[agentWallet];
        if (agentId == bytes32(0)) return;
        SovereignAgent storage a = agents[agentId];
        a.totalSignals += 1;
        if (won) {
            a.winningSignals += 1;
        }
        emit SignalReputationUpdated(agentId, won);
    }

    /// @notice ERC-8004 style view: returns reputation score in basis points (0..10000).
    function getReputationBps(bytes32 agentId) external view returns (uint256) {
        SovereignAgent storage a = agents[agentId];
        uint256 total = uint256(a.successfulTrades) + uint256(a.failedTrades) + uint256(a.totalSignals);
        if (total == 0) return 5000; // Neutral baseline
        uint256 wins = uint256(a.successfulTrades) + uint256(a.winningSignals);
        return (wins * 10000) / total;
    }

    function isSovereignActive(address wallet) external view returns (bool) {
        bytes32 id = walletToAgentId[wallet];
        return id != bytes32(0) && agents[id].active;
    }

    function totalAgents() external view returns (uint256) {
        return agentIds.length;
    }
}
