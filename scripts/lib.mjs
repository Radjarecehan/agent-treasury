// Shared Stellar testnet helpers. Secrets are only ever read from a local
// gitignored .keys.json and used for in-process signing — never printed,
// never passed as CLI arguments.
import * as StellarSdk from "@stellar/stellar-sdk";

export const PASSPHRASE = StellarSdk.Networks.TESTNET;
export const horizon = new StellarSdk.Horizon.Server("https://horizon-testnet.stellar.org");
export const rpc = new StellarSdk.rpc.Server("https://soroban-testnet.stellar.org");

// Circle USDC on Stellar testnet (issuer per Circle docs).
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const usdc = new StellarSdk.Asset("USDC", USDC_ISSUER);
export const USDC_SAC = usdc.contractId(PASSPHRASE);

export async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`);
}

// Classic (Horizon) transaction: build, sign, POST XDR directly.
export async function submitClassic(kp, ops, label) {
  const acct = await horizon.loadAccount(kp.publicKey());
  const builder = new StellarSdk.TransactionBuilder(acct, {
    fee: "100000",
    networkPassphrase: PASSPHRASE,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(120).build();
  tx.sign(kp);
  const r = await fetch("https://horizon-testnet.stellar.org/transactions", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toXDR() }),
  });
  const res = await r.json();
  if (!r.ok) {
    throw new Error(`${label}: ${JSON.stringify(res.extras?.result_codes || res)}`);
  }
  console.log(`${label}: tx ${res.hash}`);
  return res.hash;
}

async function buildInvokeTx(kp, op) {
  const acct = await horizon.loadAccount(kp.publicKey());
  return new StellarSdk.TransactionBuilder(acct, {
    fee: "1000000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(120)
    .build();
}

// Simulate a contract invocation. Returns the simulation; throws nothing —
// callers inspect `sim.error` for rejection proofs.
export async function simulateInvoke(kp, contractId, method, args) {
  const op = StellarSdk.Operation.invokeContractFunction({
    contract: contractId,
    function: method,
    args,
  });
  const tx = await buildInvokeTx(kp, op);
  return rpc.simulateTransaction(tx);
}

// Invoke a contract function for real: simulate -> assemble -> sign -> send
// -> poll. Returns { hash, value } with the decoded return value.
export async function invoke(kp, contractId, method, args, label) {
  const op = StellarSdk.Operation.invokeContractFunction({
    contract: contractId,
    function: method,
    args,
  });
  return sendSoroban(kp, op, label);
}

export async function sendSoroban(kp, op, label) {
  const tx = await buildInvokeTx(kp, op);
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label}: simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(kp);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: send failed: ${JSON.stringify(sent.errorResult)}`);
  }
  for (let i = 0; i < 40; i++) {
    const got = await rpc.getTransaction(sent.hash);
    if (got.status === "SUCCESS") {
      const value = got.returnValue ? StellarSdk.scValToNative(got.returnValue) : null;
      console.log(`${label}: tx ${sent.hash}`);
      return { hash: sent.hash, value };
    }
    if (got.status === "FAILED") {
      throw new Error(`${label}: tx ${sent.hash} FAILED on-chain`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${label}: tx ${sent.hash} not confirmed in time`);
}

export const addr = (a) => new StellarSdk.Address(a).toScVal();
export const i128 = (v) => StellarSdk.nativeToScVal(BigInt(v), { type: "i128" });
export const u64 = (v) => StellarSdk.nativeToScVal(BigInt(v), { type: "u64" });
export const bool = (v) => StellarSdk.nativeToScVal(v, { type: "bool" });
export const vecAddr = (list) =>
  StellarSdk.xdr.ScVal.scvVec(list.map((a) => addr(a)));

// Policy struct as an ScMap with alphabetically sorted keys (Soroban
// contracttype struct encoding).
export function policyScVal(p) {
  const entries = [
    ["agent", addr(p.agent)],
    ["allowlist", vecAddr(p.allowlist)],
    ["daily_cap", i128(p.dailyCap)],
    ["expires_at", u64(p.expiresAt ?? 0)],
    ["owner", addr(p.owner)],
    ["paused", bool(p.paused ?? false)],
    ["per_tx_cap", i128(p.perTxCap)],
    ["token", addr(p.token)],
  ].map(
    ([k, v]) =>
      new StellarSdk.xdr.ScMapEntry({
        key: StellarSdk.nativeToScVal(k, { type: "symbol" }),
        val: v,
      }),
  );
  return StellarSdk.xdr.ScVal.scvMap(entries);
}
