require("@nomicfoundation/hardhat-chai-matchers");
require("@nomicfoundation/hardhat-ethers");

const DEPLOYER_KEY = process.env.AEVUM_DEPLOYER_KEY || "";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      // QDay Aevum testnet runs Shanghai EVM (no MCOPY, TSTORE/TLOAD, or blob opcodes)
      evmVersion: "shanghai",
      viaIR: true,
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
      hardfork: "shanghai",
    },
    aevum: {
      url: process.env.AEVUM_RPC_URL || "https://rpc-test.qday.info",
      chainId: 44005,
      // Legacy type-0 gas price (~1 gwei) per QDay Aevum Starter Kit guidance
      gasPrice: 1_000_000_000,
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
  },
};
