// End-to-end testnet demo: deploy the treasury, fund it with real testnet
// USDC, let the agent spend inside the policy (treasury refill + an x402
// payment), and prove every rejection path. Writes proof.json (public data
// only: contract ID, tx hashes, addresses).
//
// Prereqs: npm install; contract WASM built (see README).
// Run: npm run demo
import fs from "node:fs";
import crypto from "node:crypto";
import express from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import { paymentMiddlewareFromConfig } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme as ServerScheme } from "@x402/stellar/exact/server";
import { ExactStellarScheme as ClientScheme, createEd25519Signer } from "@x402/stellar";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import {
  PASSPHRASE, horizon, usdc, USDC_SAC, friendbot, submitClassic,
  invoke, simulateInvoke, sendSoroban, addr, i128, policyScVal,
} from "./lib.mjs";

const WASM = "contracts/treasury/target/wasm32v1-none/release/treasury.wasm";
if (!fs.existsSync(WASM)) {
  console.error(`Missing ${WASM} — build the contract first (see README).`);
  process.exit(1);
}

// --- fresh testnet accounts (owner / agent / merchant / stranger) ---
let keys;
if (fs.existsSync(".keys.json")) {
  keys = JSON.parse(fs.readFileSync(".keys.json", "utf8"));
} else {
  keys = {};
  for (const name of ["owner", "agent", "merchant", "stranger"]) {
    const kp = StellarSdk.Keypair.random();
    keys[name] = { public: kp.publicKey(), secret: kp.secret() };
  }
  fs.writeFileSync(".keys.json", JSON.stringify(keys, null, 2), { mode: 0o600 });
}
const kp = Object.fromEntries(
  Object.entries(keys).map(([n, k]) => [n, StellarSdk.Keypair.fromSecret(k.secret)]),
);
for (const [name, k] of Object.entries(keys)) console.log(name, k.public);
for (const k of Object.values(keys)) await friendbot(k.public);

const proof = {
  network: "stellar:testnet",
  asset: "USDC (Circle testnet)",
  usdcSac: USDC_SAC,
  accounts: Object.fromEntries(Object.entries(keys).map(([n, k]) => [n, k.public])),
  txs: {},
  rejections: {},
};

// --- owner obtains real testnet USDC via the testnet DEX (no captcha) ---
for (const name of ["owner", "agent", "merchant"]) {
  try {
    await submitClassic(kp[name], [StellarSdk.Operation.changeTrust({ asset: usdc })], `trustline ${name}`);
  } catch (e) {
    console.log(`trustline ${name} skip: ${e.message}`);
  }
}
const ownerAcct = await horizon.loadAccount(keys.owner.public);
const usdcBal = ownerAcct.balances.find((b) => b.asset_code === "USDC");
if (!usdcBal || Number(usdcBal.balance) < 4) {
  proof.txs.usdcSwap = await submitClassic(kp.owner, [
    StellarSdk.Operation.pathPaymentStrictReceive({
      sendAsset: StellarSdk.Asset.native(),
      sendMax: "20",
      destination: keys.owner.public,
      destAsset: usdc,
      destAmount: "5",
      path: [],
    }),
  ], "swap XLM -> 5 USDC (testnet DEX)");
}

// --- deploy treasury (upload WASM + create contract, via SDK) ---
const wasm = fs.readFileSync(WASM);
const upload = await sendSoroban(
  kp.owner,
  StellarSdk.Operation.uploadContractWasm({ wasm }),
  "upload treasury WASM",
);
proof.txs.uploadWasm = upload.hash;
const wasmHash = Buffer.from(upload.value);
const create = await sendSoroban(
  kp.owner,
  StellarSdk.Operation.createCustomContract({
    address: new StellarSdk.Address(keys.owner.public),
    wasmHash,
    salt: crypto.randomBytes(32),
  }),
  "create treasury contract",
);
proof.txs.createContract = create.hash;
const contractId = create.value.toString();
proof.treasuryContract = contractId;
console.log("treasury contract", contractId);

// --- policy: per-tx 0.10 USDC, daily 0.15 USDC, allowlist agent+merchant ---
const PER_TX_CAP = 1_000_000; // 0.10 USDC (7 decimals)
const DAILY_CAP = 1_500_000; // 0.15 USDC
proof.policy = {
  perTxCapUsdc: "0.10",
  dailyCapUsdc: "0.15",
  allowlist: [keys.agent.public, keys.merchant.public],
};
proof.txs.init = (await invoke(kp.owner, contractId, "init", [
  policyScVal({
    owner: keys.owner.public,
    agent: keys.agent.public,
    token: USDC_SAC,
    perTxCap: PER_TX_CAP,
    dailyCap: DAILY_CAP,
    allowlist: [keys.agent.public, keys.merchant.public],
  }),
], "init policy")).hash;

// --- owner funds the vault with 4 USDC ---
proof.txs.fundVault = (await invoke(kp.owner, USDC_SAC, "transfer", [
  addr(keys.owner.public), addr(contractId), i128(40_000_000),
], "fund vault 4 USDC")).hash;

// --- agent spends inside the fence ---
// 1) Refill its low-balance hot wallet from the vault: 0.05 USDC.
proof.txs.agentRefill = (await invoke(kp.agent, contractId, "pay", [
  addr(keys.agent.public), i128(500_000),
], "agent refill 0.05 USDC from vault")).hash;
// 2) Direct vault payment to the approved merchant: 0.02 USDC.
proof.txs.merchantPay = (await invoke(kp.agent, contractId, "pay", [
  addr(keys.merchant.public), i128(200_000),
], "vault pay merchant 0.02 USDC")).hash;

// --- rejection proofs (simulation against the live contract) ---
async function expectReject(label, to, amount, code) {
  const sim = await simulateInvoke(kp.agent, contractId, "pay", [addr(to), i128(amount)]);
  const err = sim.error || "";
  const ok = err.includes(`#${code}`);
  console.log(`${label}: ${ok ? "REJECTED" : "NOT REJECTED (BUG)"} — ${err.split("\n")[0]}`);
  proof.rejections[label] = { rejected: ok, error: err.split("\n")[0] };
  if (!ok) throw new Error(`${label} was not rejected as expected`);
}
await expectReject("notAllowlisted", keys.stranger.public, 100_000, 3);
await expectReject("overPerTxCap", keys.merchant.public, 1_100_000, 4); // 0.11 > 0.10
await expectReject("overDailyCap", keys.merchant.public, 900_000, 5); // 0.07 spent + 0.09 > 0.15

const spent = await invoke(kp.agent, contractId, "spent_today", [], "spent_today");
proof.spentTodayUsdc = (Number(spent.value) / 1e7).toString();
console.log("spent_today (USDC):", proof.spentTodayUsdc);

// --- x402: agent pays a paid API endpoint from its refilled hot wallet ---
const app = express();
app.use(paymentMiddlewareFromConfig(
  {
    "GET /paid": {
      accepts: {
        scheme: "exact",
        price: { asset: USDC_SAC, amount: "100000" }, // 0.01 USDC
        network: "stellar:testnet",
        payTo: keys.merchant.public,
      },
      description: "Agent Treasury demo paid endpoint",
    },
  },
  new HTTPFacilitatorClient({ url: "https://www.x402.org/facilitator" }),
  [{ network: "stellar:testnet", server: new ServerScheme() }],
));
app.get("/paid", (_req, res) =>
  res.json({ ok: true, data: "paid-content", note: "agent paid 0.01 USDC via x402" }));
const server = app.listen(4021, () => console.log("merchant API :4021"));

const unpaid = await fetch("http://localhost:4021/paid");
console.log("unpaid status", unpaid.status); // expect 402
proof.x402 = { unpaidStatus: unpaid.status };

const signer = createEd25519Signer(keys.agent.secret, "stellar:testnet");
const client = new x402Client().register("stellar:testnet", new ClientScheme(signer));
client.setSpendControls({
  allowedAssets: [{ network: "stellar:testnet", asset: USDC_SAC, maxAmountPerPayment: "100000" }],
});
const fetchWithPay = wrapFetchWithPayment(fetch, client);
const paid = await fetchWithPay("http://localhost:4021/paid");
console.log("paid status", paid.status);
console.log("paid body", await paid.text());
proof.x402.paidStatus = paid.status;
const pr = paid.headers.get("payment-response") || paid.headers.get("x-payment-response");
if (pr) {
  const decoded = JSON.parse(Buffer.from(pr, "base64").toString());
  console.log("payment-response", JSON.stringify(decoded));
  proof.x402.settleTx = decoded.transaction || decoded.txHash || null;
  proof.x402.success = decoded.success;
}
server.close();

const merchantAcct = await horizon.loadAccount(keys.merchant.public);
proof.merchantUsdcBalance = merchantAcct.balances.find((b) => b.asset_code === "USDC")?.balance;
console.log("merchant USDC balance:", proof.merchantUsdcBalance);

fs.writeFileSync("proof.json", JSON.stringify(proof, null, 2));
console.log("\nproof.json written");
console.log(JSON.stringify(proof, null, 2));
