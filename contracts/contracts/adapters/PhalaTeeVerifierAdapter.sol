// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Interface matching Automata On-Chain TDX DCAP Attestation Router on Base.
interface IAutomataDcapAttestation {
    function verifyAndAttestOnChain(bytes calldata rawQuote) external view returns (bool success, bytes memory output);
}

/// @title PhalaTeeVerifierAdapter — Production Intel TDX Attestation Adapter
/// @notice Bridges SovereignRegistry.ITEEVerifier to Automata DCAP / Phala dstack quotes on Base.
///         Extracts MRTD/RTMR3 codeHash + bound agent wallet address from verified TDX reportData.
contract PhalaTeeVerifierAdapter {
    IAutomataDcapAttestation public immutable dcapVerifier;

    error InvalidQuoteLength();

    constructor(address _dcapVerifier) {
        dcapVerifier = IAutomataDcapAttestation(_dcapVerifier);
    }

    /// @dev Expected output payload from Automata TDX verifier embeds:
    ///      - bytes32 codeHash (measurement RTMR3/MRTD) at bytes [0..32]
    ///      - address reportWallet (first 20 bytes of user reportData) at bytes [32..52]
    function verifyAttestation(bytes calldata quote)
        external
        view
        returns (bool valid, bytes32 codeHash, address reportWallet)
    {
        (bool ok, bytes memory output) = dcapVerifier.verifyAndAttestOnChain(quote);
        if (!ok || output.length < 52) {
            return (false, bytes32(0), address(0));
        }

        bytes32 measuredHash;
        address wallet;
        assembly {
            measuredHash := mload(add(output, 32))
            wallet := shr(96, mload(add(output, 64)))
        }
        return (true, measuredHash, wallet);
    }
}
