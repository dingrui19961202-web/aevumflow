/**
 * AevumFlow Cloudflare Worker — HTTP 402 Metered AI API + Gasless EIP-3009 Relayer
 * Targets QDay Aevum Testnet (Chain ID 44005, RPC https://rpc-test.qday.info, tUSD8 0x4565...3483).
 *
 * Environment Secrets / Vars (configured via Cloudflare Worker settings, never committed):
 *   ROUTER_ADDRESS      - Deployed AevumFlowRouter on Aevum Testnet (44005)
 *   MERCHANT_ADDRESS    - Merchant address receiving HTTP 402 tUSD8 fees
 *   RELAYER_PRIVATE_KEY - Optional testnet-only key funded with tQDAY for gasless relay
 *   AEVUM_RPC_URL       - Defaults to https://rpc-test.qday.info
 */
import { ethers } from "ethers";

const DEFAULT_RPC = "https://rpc-test.qday.info";
const AEVUM_CHAIN_ID = 44005;
const TUSD8_ADDRESS = "0x456569838f1d43009A91ebA4263147Afd7233483";
const EXPLORER = "https://explorer-test.qday.info";
const METERED_PRICE_UNITS = "50000"; // 0.05 tUSD8 (6 decimals)

const ROUTER_ABI = [
  "function payInvoiceWithAuthorization(bytes32,address,uint256,uint256,uint8,bytes32,bytes32)",
  "function payDirectWithAuthorization(bytes32,address,address,uint256,uint256,uint256,uint8,bytes32,bytes32,string)",
  "function createStreamWithAuthorization(address,address,uint256,uint64,uint64,bool,bytes32,uint256,uint256,uint8,bytes32,bytes32) returns (uint256)",
  "function isDirectOrderPaid(bytes32) view returns (bool)",
  "function directAuthNonce(bytes32,address,uint256) view returns (bytes32)",
];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-Order-Id,X-Payment-Tx",
  "Content-Type": "application/json",
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: CORS });
}

function makeInsightPayload(topic, orderId, txHash) {
  return {
    unlocked: true,
    protocol: "AevumFlow HTTP 402 (QDay Aevum tUSD8)",
    topic: topic || "QDay Aevum Settlement",
    orderId,
    txHash,
    explorerUrl: txHash ? `${EXPLORER}/tx/${txHash}` : null,
    settledAt: new Date().toISOString(),
    insight: {
      summary: `Verified on-chain tUSD8 micro-payment (0.05 tUSD8) settled on QDay Aevum Testnet (Chain 44005) for topic: "${topic || "QDay Aevum"}".`,
      highlights: [
        "Zero payer gas spent (EIP-3009 ReceiveWithAuthorization relayed via type-0 legacy tx at ~1 gwei).",
        "Nonce cryptographically bound to (router, orderId, merchant, 50000) preventing relayer diversion.",
        "Instant on-chain receipt queryable via getLogsChunked (<=1,000 blocks/chunk).",
      ],
    },
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const rpcUrl = env.AEVUM_RPC_URL || DEFAULT_RPC;
    const routerAddr = env.ROUTER_ADDRESS || ethers.ZeroAddress;
    const merchantAddr = env.MERCHANT_ADDRESS || "0xeA57621972b3b6943F8d15EA77E40667B2aCB52f";

    // Health & relayer diagnostics
    if (url.pathname === "/" || url.pathname === "/health") {
      let relayerAddress = null;
      let relayerGasTqday = null;
      let latestBlock = null;
      try {
        const provider = new ethers.JsonRpcProvider(rpcUrl, AEVUM_CHAIN_ID, { staticNetwork: true });
        latestBlock = await provider.getBlockNumber();
        if (env.RELAYER_PRIVATE_KEY) {
          const w = new ethers.Wallet(env.RELAYER_PRIVATE_KEY, provider);
          relayerAddress = w.address;
          relayerGasTqday = ethers.formatEther(await provider.getBalance(w.address));
        }
      } catch (e) {
        return jsonResp({ ok: false, error: e.message, router: routerAddr }, 500);
      }
      return jsonResp({
        ok: true,
        service: "AevumFlow Gasless Relayer & HTTP 402 Gateway",
        chainId: AEVUM_CHAIN_ID,
        tUSD8: TUSD8_ADDRESS,
        router: routerAddr,
        merchant: merchantAddr,
        latestBlock,
        relayerEnabled: Boolean(env.RELAYER_PRIVATE_KEY),
        relayerAddress,
        relayerGasTqday,
      });
    }

    // Metered HTTP 402 AI Insight endpoint
    if (url.pathname === "/api/v1/ai-insight" && request.method === "GET") {
      const topic = url.searchParams.get("topic") || "QDay Aevum";
      const existingOrder = request.headers.get("X-Order-Id") || url.searchParams.get("orderId");

      if (existingOrder && ethers.isAddress(routerAddr) && routerAddr !== ethers.ZeroAddress) {
        try {
          const provider = new ethers.JsonRpcProvider(rpcUrl, AEVUM_CHAIN_ID, { staticNetwork: true });
          const router = new ethers.Contract(routerAddr, ROUTER_ABI, provider);
          const paid = await router.isDirectOrderPaid(existingOrder);
          if (paid) {
            return jsonResp(makeInsightPayload(topic, existingOrder, request.headers.get("X-Payment-Tx") || null), 200);
          }
        } catch {}
      }

      const now = Math.floor(Date.now() / 1000);
      const orderId = ethers.id(`AEVUMFLOW-402:${topic}:${now}:${crypto.randomUUID()}`);
      return jsonResp(
        {
          error: "Payment Required",
          status: 402,
          message: "Sign the EIP-3009 ReceiveWithAuthorization below (0 tQDAY gas required) and POST to /api/v1/relay/direct.",
          payment: {
            scheme: "aevumflow-eip3009-tusd8",
            chainId: AEVUM_CHAIN_ID,
            token: TUSD8_ADDRESS,
            router: routerAddr,
            recipient: merchantAddr,
            orderId,
            amount: METERED_PRICE_UNITS,
            amountHuman: "0.05 tUSD8",
            validAfter: 0,
            validBefore: now + 600,
            resource: "/api/v1/ai-insight",
          },
        },
        402
      );
    }

    // Gasless EIP-3009 Relayers
    if (request.method === "POST" && url.pathname.startsWith("/api/v1/relay/")) {
      if (!env.RELAYER_PRIVATE_KEY) {
        return jsonResp({ error: "Relayer wallet not funded yet on this worker; wallet self-relay fallback supported in dApp." }, 503);
      }
      if (!ethers.isAddress(routerAddr) || routerAddr === ethers.ZeroAddress) {
        return jsonResp({ error: "Router address not configured yet." }, 503);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ error: "Invalid JSON body" }, 400);
      }

      try {
        const provider = new ethers.JsonRpcProvider(rpcUrl, AEVUM_CHAIN_ID, { staticNetwork: true });
        const wallet = new ethers.Wallet(env.RELAYER_PRIVATE_KEY, provider);
        const router = new ethers.Contract(routerAddr, ROUTER_ABI, wallet);
        const overrides = { type: 0, gasPrice: 1_000_000_000n };

        if (url.pathname === "/api/v1/relay/direct") {
          const tx = await router.payDirectWithAuthorization(
            body.orderId,
            body.from,
            body.recipient,
            BigInt(body.amount),
            BigInt(body.validAfter ?? 0),
            BigInt(body.validBefore),
            Number(body.v),
            body.r,
            body.s,
            String(body.resource || "/api/v1/ai-insight"),
            overrides
          );
          await tx.wait(1);
          return jsonResp(makeInsightPayload(body.topic, body.orderId, tx.hash), 200);
        }

        if (url.pathname === "/api/v1/relay/invoice") {
          const tx = await router.payInvoiceWithAuthorization(
            body.invoiceId,
            body.from,
            BigInt(body.validAfter ?? 0),
            BigInt(body.validBefore),
            Number(body.v),
            body.r,
            body.s,
            overrides
          );
          await tx.wait(1);
          return jsonResp({ ok: true, txHash: tx.hash, explorerUrl: `${EXPLORER}/tx/${tx.hash}` }, 200);
        }

        return jsonResp({ error: "Unknown relay endpoint" }, 404);
      } catch (e) {
        return jsonResp({ error: e.shortMessage || e.message || "Relay transaction failed" }, 400);
      }
    }

    return jsonResp({ error: "Not found" }, 404);
  },
};
