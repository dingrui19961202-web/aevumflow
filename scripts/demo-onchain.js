/**
 * Executes a full end-to-end live transaction suite on QDay Aevum Testnet (Chain 44005)
 * using real tUSD8 (0x456569838f1d43009A91ebA4263147Afd7233483) and logs verifiable
 * explorer-test.qday.info transaction hashes for judges:
 *   1. Create 3-way Split-Invoice (70% / 20% / 10%)
 *   2. Settle Split-Invoice GASLESSLY via EIP-3009 ReceiveWithAuthorization
 *   3. Settle HTTP 402 Metered API Call GASLESSLY via EIP-3009
 *   4. Create Per-Second tUSD8 Stream GASLESSLY via EIP-3009
 *   5. Withdraw accrued streaming tUSD8
 *   6. Cancel stream with exact pro-rata settlement + sender refund
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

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

async function sign3009(signer, chainId, tokenAddr, to, value, validAfter, validBefore, nonce) {
  const domain = { name: "tUSD8", version: "2", chainId, verifyingContract: tokenAddr };
  const sig = await signer.signTypedData(domain, RECEIVE_TYPES, {
    from: await signer.getAddress(),
    to,
    value,
    validAfter,
    validBefore,
    nonce,
  });
  return ethers.Signature.from(sig);
}

async function main() {
  const depPath = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  const dep = JSON.parse(fs.readFileSync(depPath, "utf8"));
  const [signer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = Number(net.chainId);

  const router = await ethers.getContractAt("AevumFlowRouter", dep.router, signer);
  const erc20 = new ethers.Contract(
    dep.tUSD8,
    ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"],
    signer
  );

  const startBal = await erc20.balanceOf(signer.address);
  console.log(`Account ${signer.address} | tUSD8 balance: ${ethers.formatUnits(startBal, 6)} tUSD8`);

  const now = Math.floor(Date.now() / 1000);
  const validBefore = now + 900;
  // Secondary demo recipients (deterministic non-zero demo addresses; majority routes back to deployer to conserve faucet tUSD8)
  const partnerA = "0x000000000000000000000000000000000000dEaD";
  const partnerB = "0x1111111111111111111111111111111111111111";

  const txs = [];

  // 1. Create 3-way Split Invoice (0.50 tUSD8: 80% creator, 15% partnerA, 5% partnerB)
  const invId = ethers.id(`AEVUMFLOW-INV-${now}`);
  const invAmt = 500_000n; // 0.50 tUSD8
  const tx1 = await router.createInvoice(
    invId,
    invAmt,
    now + 3600,
    [signer.address, partnerA, partnerB],
    [8000, 1500, 500],
    "AevumFlow Live Demo — 3-Way Programmable Revenue Split"
  );
  await tx1.wait();
  txs.push({ step: "1. Create 3-Way Split Invoice (0.50 tUSD8)", hash: tx1.hash });

  // 2. Pay Split Invoice GASLESSLY via EIP-3009
  const invNonce = await router.invoiceAuthNonce(invId);
  const sigInv = await sign3009(signer, chainId, dep.tUSD8, dep.router, invAmt, 0, validBefore, invNonce);
  const tx2 = await router.payInvoiceWithAuthorization(invId, signer.address, 0, validBefore, sigInv.v, sigInv.r, sigInv.s);
  await tx2.wait();
  txs.push({ step: "2. Gasless EIP-3009 Split-Invoice Settlement", hash: tx2.hash });

  // 3. HTTP 402 Pay-Per-Call Metered Payment GASLESSLY via EIP-3009 (0.05 tUSD8)
  const orderId = ethers.id(`AEVUMFLOW-402-${now}`);
  const meteredAmt = 50_000n; // 0.05 tUSD8
  const dirNonce = await router.directAuthNonce(orderId, signer.address, meteredAmt);
  const sigDir = await sign3009(signer, chainId, dep.tUSD8, dep.router, meteredAmt, 0, validBefore, dirNonce);
  const tx3 = await router.payDirectWithAuthorization(
    orderId,
    signer.address,
    signer.address,
    meteredAmt,
    0,
    validBefore,
    sigDir.v,
    sigDir.r,
    sigDir.s,
    "/api/v1/ai-insight"
  );
  await tx3.wait();
  txs.push({ step: "3. Gasless HTTP 402 Metered API Payment (0.05 tUSD8)", hash: tx3.hash });

  // 4. Create Per-Second tUSD8 Stream GASLESSLY via EIP-3009 (0.30 tUSD8 over 120s)
  const latestBlk = await ethers.provider.getBlock("latest");
  const startTime = Number(latestBlk.timestamp) - 10; // started 10s ago so claimable > 0 immediately
  const stopTime = startTime + 120;
  const streamDeposit = 300_000n; // 0.30 tUSD8
  const salt = ethers.id(`AEVUMFLOW-STREAM-${now}`);
  const streamNonce = await router.streamAuthNonce(signer.address, streamDeposit, startTime, stopTime, true, salt);
  const sigStream = await sign3009(signer, chainId, dep.tUSD8, dep.router, streamDeposit, 0, validBefore, streamNonce);
  const tx4 = await router.createStreamWithAuthorization(
    signer.address,
    signer.address,
    streamDeposit,
    startTime,
    stopTime,
    true,
    salt,
    0,
    validBefore,
    sigStream.v,
    sigStream.r,
    sigStream.s
  );
  await tx4.wait();
  const streamId = (await router.nextStreamId()) - 1n;
  txs.push({ step: `4. Gasless EIP-3009 Stream Created (streamId=${streamId}, 0.30 tUSD8 / 120s)`, hash: tx4.hash });

  // 5. Withdraw accrued streaming tUSD8
  const tx5 = await router.withdrawFromStream(streamId);
  await tx5.wait();
  txs.push({ step: `5. Stream Partial Withdrawal (streamId=${streamId})`, hash: tx5.hash });

  // 6. Cancel stream with exact pro-rata refund
  const tx6 = await router.cancelStream(streamId);
  await tx6.wait();
  txs.push({ step: `6. Stream Pro-Rata Cancel & Refund (streamId=${streamId})`, hash: tx6.hash });

  const endBal = await erc20.balanceOf(signer.address);
  console.log("\n=== LIVE AEVUM TESTNET TX PROOFS ===");
  for (const t of txs) {
    console.log(`${t.step}\n  https://explorer-test.qday.info/tx/${t.hash}`);
  }
  console.log(`Ending tUSD8 balance: ${ethers.formatUnits(endBal, 6)} tUSD8`);

  dep.demoTxs = txs.map((t) => ({ ...t, url: `https://explorer-test.qday.info/tx/${t.hash}` }));
  fs.writeFileSync(depPath, JSON.stringify(dep, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
