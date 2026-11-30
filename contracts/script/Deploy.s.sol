// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Script, console} from "forge-std/Script.sol";
import {Dojang} from "../src/Dojang.sol";
import {IPermit2, IV3Factory} from "../src/interfaces/IExternal.sol";

/// @notice Deploys Dojang on HSK Chain mainnet (177) or testnet (133). The contract has no owner, so
///         whoever deploys it gains nothing.
///
/// Run it through `npm run deploy -- testnet --account <keystore name>`. That command broadcasts this
/// script and then records the address in deployments/, once the chain confirms the contract is there.
/// This script records nothing itself: a script runs before its transactions are sent, so anything it
/// wrote down would be a prediction, and would stay behind if the broadcast failed.
contract Deploy is Script {
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant FACTORY_MAINNET = 0x972cA9D1662F5e029cD18327D29026532E84c742;
    address constant FACTORY_TESTNET = 0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0;

    function run() external {
        (address factory, string memory name) = block.chainid == 177
            ? (FACTORY_MAINNET, "mainnet")
            : block.chainid == 133 ? (FACTORY_TESTNET, "testnet") : (address(0), "");
        require(factory != address(0), "Deploy: this script knows HSK Chain mainnet (177) and testnet (133) only");

        vm.startBroadcast();
        Dojang dojang = new Dojang(IPermit2(PERMIT2), IV3Factory(factory));
        vm.stopBroadcast();

        console.log("Dojang for", name, "would be at", address(dojang));
        console.log("That address is real only once the transaction above is broadcast and confirmed.");
    }
}
