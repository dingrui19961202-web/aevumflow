# AevumFlow — Gasless `tUSD8` Payment Rails on QDay Aevum

> **Aevum Builder Challenge #1 (DoraHacks) Submission** — Complete end-to-end stablecoin payment infrastructure built natively for **QDay Aevum Testnet (Chain ID `44005`, Shanghai EVM)** and **`tUSD8` (`0x456569838f1d43009A91ebA4263147Afd7233483`)**.

## Problem Solved
Stablecoin apps routinely fail real-world adoption for three reasons:
1. **Gas onboarding friction**: buyers holding `tUSD8` cannot pay without first acquiring native `tQDAY` gas.
2. **Rigid 1-to-1 checkout**: modern commerce, creator platforms, and AI agents require atomic multi-party revenue splits, continuous per-second payroll/subscriptions, and stateless pay-per-call HTTP 402 API metering.
3. **Relayer trust risk**: naïve meta-transaction contracts let relayers redirect payments or alter terms.

**AevumFlow** solves all three in a single, audited **Shanghai-EVM** contract (`AevumFlowRouter.sol`) paired with a **Cloudflare Worker EIP-3009 Gasless Relayer + HTTP 402 API** and a zero-build **Web dApp**.

---

## Architecture

```mermaid
flowchart LR
    U[Payer Wallet<br/>0 tQDAY required] -->|1. Sign EIP-712<br/>ReceiveWithAuthorization| UI[AevumFlow Web dApp]
    UI -->|2. POST signed auth| R[Cloudflare Worker Relayer<br/>& HTTP 402 API]
    R -->|3. Type-0 Tx on Chain 44005| C[AevumFlowRouter.sol<br/>Shanghai EVM]
    C -->|4. receiveWithAuthorization<br/>nonce bound to terms| T[tUSD8 ERC-20 / EIP-3009<br/>0x4565...3483]
    C -->|Split-Invoice| M[Up to 8 Recipients<br/>0 rounding dust]
    C -->|HTTP 402 Metered| API[Merchant + Instant<br/>HTTP 200 Unlock]
    C -->|Per-Second Stream| EMP[Continuous Payroll<br/>Withdraw / Pro-Rata Cancel]
```

### Three Production Payment Flows
| Flow | Standard Mode | Gasless EIP-3009 Mode | Anti-Tamper Nonce Binding |
|---|---|---|---|
| **1. Split-Invoices** | `createInvoice` + `payInvoice` | `payInvoiceWithAuthorization` | `keccak256(router, "AEVUMFLOW_INVOICE", invoiceId)` |
| **2. HTTP 402 API Metering** | `payDirect` | `payDirectWithAuthorization` | `keccak256(router, "AEVUMFLOW_DIRECT", orderId, recipient, amount)` |
| **3. Streaming Payroll** | `createStream` | `createStreamWithAuthorization` | `keccak256(router, "AEVUMFLOW_STREAM", recipient, deposit, start, stop, cancelable, salt)` |

### QDay Aevum Engineering Guarantees
- **Strictly Shanghai EVM (`evmVersion: "shanghai"`)**: Verified via `npm run check:opcodes` (`scripts/check-shanghai-opcodes.js`) confirming **0 Cancun opcodes** (`TLOAD`, `TSTORE`, `MCOPY`, `BLOBHASH`, `BLOBBASEFEE`).
- **Aevum RPC Log Limit Compliant**: Web dApp scans on-chain receipts using `getLogsChunked` (`<= 1,000` blocks per `eth_getLogs` call).
- **Zero Rounding Dust**: Multi-recipient split disbursements route exact remainder to the final recipient, leaving `0` stranded micro-`tUSD8` inside the router.
- **CEI + ReentrancyGuard**: State transitions complete before external `tUSD8` calls across every entrypoint.

---

## Live Deployment & On-Chain Proofs (QDay Aevum Testnet `44005`)

- **Network**: QDay Aevum Testnet (`Chain ID 44005`, RPC `https://rpc-test.qday.info`)
- **Stablecoin (`tUSD8`)**: [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483)
- **Live Web dApp**: `https://dingrui19961202-web.github.io/aevumflow/`
- **Live HTTP 402 & Gasless Relayer**: `https://aevumflow-relayer.tablesnap-studio.workers.dev` (`/health` & `/api/v1/ai-insight` verified live on Aevum block 4,921,414+)
- **Deployed `AevumFlowRouter`**: *Pending initial testnet faucet funding (`deployments/aevum.json` will be updated upon live deploy)*

---

## Quickstart & Verification

```bash
npm install
npm run compile          # Compiles Solidity 0.8.24 targeting Shanghai EVM
npm run check:opcodes    # Verifies 0 Cancun opcodes in init & runtime bytecode
npm test                 # Runs full EIP-3009 split, HTTP 402 & streaming suite
```

### Deploy & Run Live On-Chain Demo on Aevum Testnet
```bash
export AEVUM_DEPLOYER_KEY=0x<TESTNET_ONLY_PRIVATE_KEY>
npm run deploy:aevum     # Deploys AevumFlowRouter wired to real tUSD8
npm run demo:aevum       # Executes all 6 live on-chain tUSD8 txs & prints explorer links
```

---

## Credits & License
- **License**: MIT (see [LICENSE](./LICENSE)).
- Based in part on network parameters, EIP-3009 conventions, and chunked-log guidance from **Aevum Starter Kit (MIT, PQA Labs)**. See [NOTICE.md](./NOTICE.md) for third-party dependency licenses.
