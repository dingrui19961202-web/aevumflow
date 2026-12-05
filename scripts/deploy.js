const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const AEVUM_TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const bal = await ethers.provider.getBalance(deployer.address);

  console.log(`Deploying AevumFlowRouter on ${network.name} (chainId=${net.chainId})`);
  console.log(`Deployer: ${deployer.address} | Balance: ${ethers.formatEther(bal)} tQDAY`);

  let tokenAddress = process.env.TUSD8_ADDRESS || AEVUM_TUSD8;
  if (net.chainId === 31337n) {
    const MockUSD8 = await ethers.getContractFactory("MockUSD8");
    const mock = await MockUSD8.deploy();
    await mock.waitForDeployment();
    tokenAddress = await mock.getAddress();
    console.log(`Deployed MockUSD8 locally: ${tokenAddress}`);
  }

  const Router = await ethers.getContractFactory("AevumFlowRouter");
  const router = await Router.deploy(tokenAddress);
  const deployTx = router.deploymentTransaction();
  await router.waitForDeployment();
  const routerAddr = await router.getAddress();
  const receipt = await deployTx.wait();

  const out = {
    network: network.name,
    chainId: Number(net.chainId),
    deployer: deployer.address,
    tUSD8: tokenAddress,
    router: routerAddr,
    txHash: deployTx.hash,
    blockNumber: receipt.blockNumber,
    explorerRouter: `https://explorer-test.qday.info/address/${routerAddr}`,
    explorerTx: `https://explorer-test.qday.info/tx/${deployTx.hash}`,
    deployedAt: new Date().toISOString(),
  };

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${network.name}.json`), JSON.stringify(out, null, 2));

  console.log("DEPLOYMENT_COMPLETE:", JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
