/**
 * Verifies that compiled contract bytecodes contain ZERO Cancun/post-Shanghai opcodes
 * (TLOAD 0x5c, TSTORE 0x5d, MCOPY 0x5e, BLOBHASH 0x49, BLOBBASEFEE 0x4a),
 * preventing `invalid opcode` reverts on QDay Aevum Testnet (Chain ID 44005).
 */
const fs = require("fs");
const path = require("path");

const FORBIDDEN = {
  0x49: "BLOBHASH",
  0x4a: "BLOBBASEFEE",
  0x5c: "TLOAD",
  0x5d: "TSTORE",
  0x5e: "MCOPY",
};

function scanBytecode(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = Buffer.from(clean, "hex");
  const hits = [];
  // Skip CBOR metadata suffix at end of bytecode if present (last 2 bytes = metadata length)
  let end = bytes.length;
  if (bytes.length >= 2) {
    const metaLen = bytes.readUInt16BE(bytes.length - 2);
    if (metaLen > 0 && metaLen + 2 < bytes.length) {
      // Solidity appends a264... CBOR metadata; check common prefix 0xa2
      const metaStart = bytes.length - 2 - metaLen;
      if (bytes[metaStart] === 0xa2 || bytes[metaStart] === 0xa1) {
        end = metaStart;
      }
    }
  }
  for (let i = 0; i < end; i++) {
    const op = bytes[i];
    if (op >= 0x60 && op <= 0x7f) {
      // PUSH1..PUSH32: skip immediate data bytes
      i += op - 0x5f;
      continue;
    }
    if (FORBIDDEN[op]) {
      hits.push({ offset: i, opcode: `0x${op.toString(16)}`, name: FORBIDDEN[op] });
    }
  }
  return hits;
}

const artifactsDir = path.join(__dirname, "..", "artifacts", "contracts");
let checked = 0;
let failed = 0;

for (const solDir of fs.readdirSync(artifactsDir)) {
  const fullDir = path.join(artifactsDir, solDir);
  if (!fs.statSync(fullDir).isDirectory()) continue;
  for (const file of fs.readdirSync(fullDir)) {
    if (!file.endsWith(".json") || file.endsWith(".dbg.json")) continue;
    const art = JSON.parse(fs.readFileSync(path.join(fullDir, file), "utf8"));
    if (!art.deployedBytecode || art.deployedBytecode === "0x") continue;
    checked++;
    const hitsInit = scanBytecode(art.bytecode);
    const hitsRun = scanBytecode(art.deployedBytecode);
    if (hitsInit.length || hitsRun.length) {
      failed++;
      console.error(`FAIL ${art.contractName}:`, { init: hitsInit, runtime: hitsRun });
    } else {
      console.log(`PASS [Shanghai EVM safe] ${art.contractName} (runtime ${(art.deployedBytecode.length - 2) / 2} bytes)`);
    }
  }
}

if (checked === 0) {
  console.error("No compiled contract artifacts found. Run `npm run compile` first.");
  process.exit(1);
}
if (failed > 0) {
  process.exit(1);
}
console.log(`All ${checked} contracts verified 100% Shanghai-EVM compatible for QDay Aevum (Chain 44005).`);
