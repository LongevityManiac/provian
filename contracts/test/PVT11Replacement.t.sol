// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "./MockTokens.sol";
import {MockEpochClock} from "./MockEpochClock.sol";
import {ProvianOwnershipRegistry} from "../src/ProvianOwnershipRegistry.sol";
import {ProvianProtocolPointerV2} from "../src/ProvianProtocolPointerV2.sol";
import {ProvianHashAccount} from "../src/ProvianHashAccount.sol";
import {ProvianRecourseEscrow} from "../src/ProvianRecourseEscrow.sol";
import {ProvianRecourseProjectPool} from "../src/ProvianRecourseProjectPool.sol";
import {RecourseInstitutionSeeds} from "../src/RecourseInstitutionSeeds.sol";

contract PVT11ReplacementTest is Test {
    function testConstructorChecksBothPriorModes() public {
        ProvianHashAccount authority = new ProvianHashAccount(sha256("test authority"));
        ProvianProtocolPointerV2 pointer = new ProvianProtocolPointerV2(address(authority));
        ProvianOwnershipRegistry prior = new ProvianOwnershipRegistry(pointer, address(this), false, address(0));
        address[13] memory targets;
        bytes32[13] memory hashes;
        for (uint256 i; i < 13; ++i) {
            if (i == 2) continue;
            targets[i] = address(uint160(100 + i));
            vm.etch(targets[i], hex"00");
            hashes[i] = targets[i].codehash;
        }
        targets[11] = address(prior);
        hashes[11] = address(prior).codehash;
        vm.mockCall(targets[0], abi.encodeWithSignature("registryOperator()"), abi.encode(address(prior)));
        vm.prank(address(authority));
        pointer.publish(0, targets, hashes);
        vm.expectRevert(ProvianOwnershipRegistry.InvalidBinding.selector);
        new ProvianOwnershipRegistry(pointer, address(this), false, targets[10]);
        vm.expectRevert(ProvianOwnershipRegistry.InvalidBinding.selector);
        new ProvianOwnershipRegistry(pointer, address(authority), true, address(prior));
        vm.expectRevert(ProvianOwnershipRegistry.InvalidBinding.selector);
        new ProvianOwnershipRegistry(pointer, address(this), true, address(0));
        assertEq(
            new ProvianOwnershipRegistry(pointer, address(this), false, address(prior)).previousRegistry(),
            address(prior)
        );
    }

    function testPublicationLocksEscrowButProjectUSDCExitsRemain() public {
        MockUSDC token = new MockUSDC();
        MockEpochClock clock = new MockEpochClock(0);
        address fee = address(0xBEE);
        address target = address(0xCAFE);
        ProvianRecourseEscrow escrow = new ProvianRecourseEscrow(
            address(this),
            fee,
            address(token),
            address(1),
            address(clock),
            address(1),
            RecourseInstitutionSeeds.SeedManifest(address(0), 0, 0, 0, 0, 0)
        );
        ProvianRecourseProjectPool pool =
            new ProvianRecourseProjectPool(address(this), fee, address(token), address(1), address(clock));
        token.mint(address(this), 4000);
        token.approve(address(escrow), 1000);
        token.approve(address(pool), 3000);
        uint256 deadline = block.timestamp + 1 days;
        escrow.createEscrow(bytes32("locked"), target, 1000, deadline, ProvianRecourseEscrow.Currency.USDC);
        escrow.fundEscrow(bytes32("locked"), false);
        for (uint256 i = 1; i <= 3; ++i) {
            pool.createPool(
                bytes32(i), target, i == 1 ? 2000 : 1000, deadline, ProvianRecourseProjectPool.Currency.USDC
            );
            pool.contribute(bytes32(i), 1000);
        }
        clock.setUnpublished(true);
        vm.expectRevert(RecourseInstitutionSeeds.CustodySeedsIncomplete.selector);
        escrow.releaseEscrow(bytes32("locked"));
        assertEq(token.balanceOf(address(escrow)), 1000);
        pool.withdrawContribution(bytes32(uint256(1)));
        pool.executePool(bytes32(uint256(2)), false);
        vm.warp(deadline);
        vm.prank(address(0xFED));
        pool.refundPool(bytes32(uint256(3)));
        assertEq(token.balanceOf(address(pool)), 0);
        assertEq(token.balanceOf(address(this)), 2000);
        assertEq(token.balanceOf(target), 995);
        assertEq(token.balanceOf(fee), 5);
    }
}
