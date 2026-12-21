# Agent Treasury — an agent wallet with real limits

**Problem.** AI agents are starting to pay for APIs over [x402](https://www.x402.org/).
Giving an agent a normal wallet is all-or-nothing: a leaked agent key, a prompt
injection, or a buggy loop can drain the whole balance to anyone.

**Solution.** The money sits in a **Soroban vault contract** on Stellar. The
agent key can only move funds inside a policy the owner set **on-chain**:

- **Allowlist** — only approved recipients (merchants, and the agent's own
  low-balance hot wallet) can ever receive funds.
- **Per-transaction cap** — no single payment above the limit.
- **Daily budget** — total spend per UTC day is capped, enforced by the
  contract, resetting at the day boundary.
- **Expiry + pause** — the owner can time-box the policy or freeze it instantly.
- **Immutable token/owner** — a policy update can tighten limits but can never
  redirect the vault to another asset or owner.

Worst case if the agent key is compromised: one day's budget, and only to
recipients the owner already approved. The agent pays x402 endpoints from its
hot wallet, which can only be refilled through the vault — so the fence holds
end to end.

Built for **Stellar Hacks: Full Orbit** (the "Agent wallet with real limits"
idea from the official Ideas tab).

## Live testnet proof (21 Dec 2026)

Real Circle **USDC on Stellar testnet** (SAC
`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`), obtained by
swapping friendbot XLM on the testnet DEX — no faucet captcha needed.

| Item | Value |
|---|---|
| Treasury contract | `CBGADZYZPVWFUTDTX5K7HQO6HKVGOP7RJDLIVAVOCTNGFXZ36GV7AU6O` |
| Policy | per-tx cap 0.10 USDC, daily cap 0.15 USDC, allowlist = agent + merchant |
| Create contract tx | `b9c70c5f4d8ab75c258d210eae44ba6a719109ececb75dbfa178ee6dd4918501` |
| Init policy tx | `164843bdc2d3dbcafbb8930077889ea220f42e0304b894d5bfb02874915b5283` |
| Fund vault 4 USDC tx | `6226d2308cfb8358870dd779a6312e663a0db1f6a804cca5fdd53ceebba85bb4` |
| Agent refill 0.05 USDC tx | `5a914c9628516193cb396b470ae9a1eeb5c822cca9c824665a8b3edfa4773a6a` |
| Vault → merchant 0.02 USDC tx | `2c9a823c329d696c0af006255d095eb90e8594e817e8eeade3a02494aa8a2f4c` |
| x402 settle tx (0.01 USDC) | `244e18f35720ba1b29a0f102b4d71ec5eafa15ea3b7bbec078ab670e483df484` |

Rejection proofs, simulated against the live contract after 0.07 USDC spent:

- Pay a non-allowlisted stranger → `Error(Contract, #3)` **NotAllowlisted**
- Pay 0.11 USDC → `Error(Contract, #4)` **OverPerTxCap**
- Pay 0.09 USDC (0.07 + 0.09 > 0.15 daily) → `Error(Contract, #5)` **OverDailyCap**

x402 flow: unpaid request → **HTTP 402**; agent pays 0.01 USDC from its
vault-refilled hot wallet → **HTTP 200**, settled on `stellar:testnet` via the
Coinbase x402 facilitator. Full machine-readable record: [`proof.json`](proof.json).
Verify any tx at `https://stellar.expert/explorer/testnet/tx/<hash>`.

## Architecture

```
Owner ──funds──▶ ┌─────────────────────────────┐
                 │  Treasury (Soroban)         │
Owner ──policy──▶│  allowlist · per-tx cap     │
                 │  daily cap · expiry · pause │
                 └──────┬──────────────┬───────┘
              refill    │              │ direct pay
                 ┌──────▼──────┐  ┌────▼─────────┐
                 │ Agent hot   │  │  Merchant    │
                 │ wallet      │  └──────────────┘
                 └──────┬──────┘
                   x402 │ 0.01 USDC
                 ┌──────▼──────────────┐
                 │ Paid API (Express + │
                 │ @x402/express)      │
                 └─────────────────────┘
```

- `contracts/treasury/` — Rust/Soroban contract (`init`, `pay`, `set_paused`,
  `update_policy`, `policy`, `spent_today`, `remaining_today`, `balance`)
  with 4 unit tests covering every rejection path, the daily reset, pause,
  expiry, and invalid-policy/double-init guards.
- `scripts/demo.mjs` — one-command end-to-end testnet run: fresh accounts,
  USDC via testnet DEX, deploy, policy, funding, agent spend, rejection
  proofs, x402 payment. Writes `proof.json`.
- `scripts/lib.mjs` — Stellar helpers. Secrets live only in a gitignored
  `.keys.json` (mode 600), are used for in-process signing, and are never
  printed or passed as CLI arguments.
- `web/index.html` — read-only dashboard rendering `proof.json`.

## Run it (clone → build → run)

Prereqs: Node 20+, Rust with the `wasm32v1-none` target, and
[Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30+.

```bash
git clone https://github.com/Radjarecehan/agent-treasury.git
cd agent-treasury
npm install

# Contract tests (4 tests)
cd contracts/treasury && cargo test && stellar contract build && cd ../..

# Full testnet demo (deploys a fresh treasury, writes proof.json)
npm run demo

# Dashboard
npm run dashboard   # http://localhost:4022/web/
```

## Honest limitations

- **x402 pays from the agent hot wallet, not directly from the contract.**
  The x402 Stellar scheme signs a transfer authorization with an ed25519
  account key; a contract-address payer would need a custom-account
  `__check_auth` integration. The vault still bounds total exposure because
  the hot wallet can only be refilled through the policy. Direct
  contract-to-merchant payments are already supported by `pay()`.
- Rejection proofs are **simulations against the live deployed contract**
  (plus unit tests), not failed transactions submitted on-chain.
- The dashboard is a read-only proof viewer; policy editing is via contract
  calls (`update_policy` / `set_paused`), not yet a UI.
- Testnet only. Mainnet use would need an audit, multisig owner, and
  monitoring/alerting on `pay` events.

## License

MIT

Demo video: [`demo.mp4`](demo.mp4) (28s).
