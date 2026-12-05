const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

async function signReceiveAuth(signer, token, to, value, validAfter, validBefore, nonce) {
  const { chainId } = await ethers.provider.getNetwork();
  const domain = {
    name: "tUSD8",
    version: "2",
    chainId,
    verifyingContract: await token.getAddress(),
  };
  const msg = {
    from: await signer.getAddress(),
    to,
    value,
    validAfter,
    validBefore,
    nonce,
  };
  const sig = await signer.signTypedData(domain, RECEIVE_TYPES, msg);
  return ethers.Signature.from(sig);
}

describe("AevumFlowRouter (Shanghai EVM / tUSD8 EIP-3009 Suite)", function () {
  let token, router;
  let deployer, merchant, creator, affiliate, payer, relayer, employee;

  const U = (n) => ethers.parseUnits(String(n), 6);

  beforeEach(async function () {
    [deployer, merchant, creator, affiliate, payer, relayer, employee] = await ethers.getSigners();
    const MockUSD8 = await ethers.getContractFactory("MockUSD8");
    token = await MockUSD8.deploy();
    await token.waitForDeployment();

    const AevumFlowRouter = await ethers.getContractFactory("AevumFlowRouter");
    router = await AevumFlowRouter.deploy(await token.getAddress());
    await router.waitForDeployment();

    await token.mint(payer.address, U(1000));
  });

  describe("1. Split-Invoices (Standard & Gasless EIP-3009)", function () {
    it("creates a 3-way split invoice and settles via standard approve+pay with zero dust loss", async function () {
      const invId = ethers.id("INV-2026-001");
      // Odd amount (10.000001 tUSD8) to verify zero rounding dust stranded in router
      const amount = 10_000_001n;
      const now = await time.latest();
      await router
        .connect(merchant)
        .createInvoice(
          invId,
          amount,
          now + 3600,
          [merchant.address, creator.address, affiliate.address],
          [7500, 1500, 1000],
          "Enterprise API Plan + Creator Royalty"
        );

      await token.connect(payer).approve(await router.getAddress(), amount);
      await expect(router.connect(payer).payInvoice(invId))
        .to.emit(router, "InvoicePaid")
        .withArgs(invId, payer.address, amount, false);

      const mBal = await token.balanceOf(merchant.address);
      const cBal = await token.balanceOf(creator.address);
      const aBal = await token.balanceOf(affiliate.address);
      expect(mBal + cBal + aBal).to.equal(amount);
      expect(await token.balanceOf(await router.getAddress())).to.equal(0n);
      expect(await router.totalInvoicesPaid()).to.equal(1n);
    });

    it("settles a split invoice GASLESSLY via EIP-3009 relayed by a third party", async function () {
      const invId = ethers.id("INV-GASLESS-002");
      const amount = U(25);
      const now = await time.latest();
      await router
        .connect(merchant)
        .createInvoice(invId, amount, now + 3600, [merchant.address, affiliate.address], [9000, 1000], "Gasless SaaS Invoice");

      const nonce = await router.invoiceAuthNonce(invId);
      const sig = await signReceiveAuth(payer, token, await router.getAddress(), amount, 0, now + 600, nonce);

      // Relayer submits tx; payer never sends an on-chain tx or spends tQDAY
      await expect(
        router
          .connect(relayer)
          .payInvoiceWithAuthorization(invId, payer.address, 0, now + 600, sig.v, sig.r, sig.s)
      )
        .to.emit(router, "InvoicePaid")
        .withArgs(invId, payer.address, amount, true);

      expect(await token.balanceOf(merchant.address)).to.equal(U(22.5));
      expect(await token.balanceOf(affiliate.address)).to.equal(U(2.5));

      // Replay must revert
      await expect(
        router.connect(relayer).payInvoiceWithAuthorization(invId, payer.address, 0, now + 600, sig.v, sig.r, sig.s)
      ).to.be.revertedWithCustomError(router, "InvoiceNotOpen");
    });

    it("rejects invalid splits, expired invoices, and unauthorized cancel", async function () {
      const invId = ethers.id("INV-BAD-003");
      await expect(
        router.connect(merchant).createInvoice(invId, U(10), 0, [merchant.address], [9999], "bad bps")
      ).to.be.revertedWithCustomError(router, "InvalidSplits");

      const now = await time.latest();
      await router.connect(merchant).createInvoice(invId, U(10), now + 60, [merchant.address], [10000], "short expiry");
      await expect(router.connect(payer).cancelInvoice(invId)).to.be.revertedWithCustomError(router, "NotInvoiceCreator");

      await time.increase(120);
      await token.connect(payer).approve(await router.getAddress(), U(10));
      await expect(router.connect(payer).payInvoice(invId)).to.be.revertedWithCustomError(router, "InvoiceExpired");
    });
  });

  describe("2. HTTP 402 Stateless Metered Direct Payments", function () {
    it("settles gasless HTTP 402 API call and blocks relayer tampering with recipient or amount", async function () {
      const orderId = ethers.id("402-REQ-9941");
      const amount = U(0.05);
      const now = await time.latest();
      const nonce = await router.directAuthNonce(orderId, merchant.address, amount);
      const sig = await signReceiveAuth(payer, token, await router.getAddress(), amount, 0, now + 600, nonce);

      // Malicious relayer attempts to divert funds to itself -> nonce mismatch -> InvalidSignature!
      await expect(
        router
          .connect(relayer)
          .payDirectWithAuthorization(orderId, payer.address, relayer.address, amount, 0, now + 600, sig.v, sig.r, sig.s, "/api/v1/ai-insight")
      ).to.be.revertedWithCustomError(token, "InvalidSignature");

      // Honest relay succeeds
      await expect(
        router
          .connect(relayer)
          .payDirectWithAuthorization(orderId, payer.address, merchant.address, amount, 0, now + 600, sig.v, sig.r, sig.s, "/api/v1/ai-insight")
      )
        .to.emit(router, "DirectPaid")
        .withArgs(orderId, payer.address, merchant.address, amount, true, "/api/v1/ai-insight");

      expect(await router.isDirectOrderPaid(orderId)).to.equal(true);
      expect(await token.balanceOf(merchant.address)).to.equal(amount);
    });
  });

  describe("3. Per-Second Streaming tUSD8 Payroll (Standard & Gasless EIP-3009)", function () {
    it("creates a gasless stream, accrues linearly per second, withdraws, and cancels with exact pro-rata refund", async function () {
      const now = await time.latest();
      const startTime = now + 10;
      const stopTime = startTime + 1000;
      const deposit = U(100);
      const salt = ethers.id("PAYROLL-DEC-2026");

      const nonce = await router.streamAuthNonce(employee.address, deposit, startTime, stopTime, true, salt);
      const sig = await signReceiveAuth(payer, token, await router.getAddress(), deposit, 0, now + 600, nonce);

      await expect(
        router
          .connect(relayer)
          .createStreamWithAuthorization(
            payer.address,
            employee.address,
            deposit,
            startTime,
            stopTime,
            true,
            salt,
            0,
            now + 600,
            sig.v,
            sig.r,
            sig.s
          )
      )
        .to.emit(router, "StreamCreated")
        .withArgs(1n, payer.address, employee.address, deposit, startTime, stopTime, true, true);

      // Move to 25% elapsed (250s after start)
      await time.increaseTo(startTime + 250);
      expect(await router.claimableAmount(1n)).to.equal(U(25));

      // Employee withdraws at ~25%
      await router.connect(employee).withdrawFromStream(1n);
      const withdrawnAfterFirst = await token.balanceOf(employee.address);
      expect(withdrawnAfterFirst).to.be.gte(U(25));

      // Sender cancels at 60% elapsed -> employee gets remaining vested up to cancel time, sender gets exact unvested refund
      const senderBefore = await token.balanceOf(payer.address);
      await time.increaseTo(startTime + 600);
      await router.connect(payer).cancelStream(1n);

      const empTotal = await token.balanceOf(employee.address);
      const senderRefund = (await token.balanceOf(payer.address)) - senderBefore;
      expect(empTotal + senderRefund).to.equal(deposit);
      expect(await token.balanceOf(await router.getAddress())).to.equal(0n);
      expect(await router.claimableAmount(1n)).to.equal(0n);
    });

    it("enforces non-cancelable streams and full 100% claim after stopTime", async function () {
      const now = await time.latest();
      const start = now + 5;
      const stop = start + 100;
      const deposit = U(50);

      await token.connect(payer).approve(await router.getAddress(), deposit);
      await router.connect(payer).createStream(employee.address, deposit, start, stop, false);

      await expect(router.connect(payer).cancelStream(1n)).to.be.revertedWithCustomError(router, "StreamNotCancelable");

      await time.increaseTo(stop + 50);
      expect(await router.claimableAmount(1n)).to.equal(deposit);
      await router.connect(employee).withdrawFromStream(1n);
      expect(await token.balanceOf(employee.address)).to.equal(deposit);
    });
  });
});
