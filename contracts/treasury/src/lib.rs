#![no_std]
//! Agent Treasury — a Soroban vault that lets an AI agent spend, but only
//! inside a policy the owner set on-chain:
//!   * only to allowlisted recipients (approved merchants / the agent's
//!     own low-balance hot wallet),
//!   * at most `per_tx_cap` per payment,
//!   * at most `daily_cap` per UTC day (ledger timestamp / 86400),
//!   * only before `expires_at` (0 = no expiry), and not while paused.
//!
//! The agent key can be compromised without draining the vault: the worst
//! case is one day's budget, and only to recipients the owner approved.
//! The owner can pause or tighten the policy at any time.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    NotAllowlisted = 3,
    OverPerTxCap = 4,
    OverDailyCap = 5,
    InvalidAmount = 6,
    Paused = 7,
    Expired = 8,
    InvalidPolicy = 9,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Policy {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub per_tx_cap: i128,
    pub daily_cap: i128,
    pub allowlist: Vec<Address>,
    /// Unix seconds; 0 means the policy never expires.
    pub expires_at: u64,
    pub paused: bool,
}

#[contracttype]
pub enum DataKey {
    Policy,
    SpentDay,   // u64 day index (timestamp / 86400)
    SpentToday, // i128 spent on SpentDay
}

#[contract]
pub struct Treasury;

fn load_policy(env: &Env) -> Result<Policy, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(Error::NotInitialized)
}

fn validate(policy: &Policy) -> Result<(), Error> {
    if policy.per_tx_cap <= 0 || policy.daily_cap < policy.per_tx_cap {
        return Err(Error::InvalidPolicy);
    }
    if policy.allowlist.is_empty() || policy.allowlist.len() > 32 {
        return Err(Error::InvalidPolicy);
    }
    Ok(())
}

#[contractimpl]
impl Treasury {
    /// One-time setup. The owner funds the vault afterwards by transferring
    /// the policy token to this contract's address.
    pub fn init(env: Env, policy: Policy) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Policy) {
            return Err(Error::AlreadyInitialized);
        }
        validate(&policy)?;
        policy.owner.require_auth();
        env.storage().instance().set(&DataKey::Policy, &policy);
        env.storage().instance().set(&DataKey::SpentToday, &0i128);
        env.storage().instance().set(&DataKey::SpentDay, &0u64);
        env.events()
            .publish((symbol_short!("init"), policy.agent.clone()), policy.daily_cap);
        Ok(())
    }

    /// The only way money leaves the vault. Called by the agent.
    pub fn pay(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let policy = load_policy(&env)?;
        policy.agent.require_auth();
        if policy.paused {
            return Err(Error::Paused);
        }
        if policy.expires_at != 0 && env.ledger().timestamp() > policy.expires_at {
            return Err(Error::Expired);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !policy.allowlist.contains(&to) {
            return Err(Error::NotAllowlisted);
        }
        if amount > policy.per_tx_cap {
            return Err(Error::OverPerTxCap);
        }
        let today = env.ledger().timestamp() / 86_400;
        let spent_day: u64 = env.storage().instance().get(&DataKey::SpentDay).unwrap_or(0);
        let mut spent: i128 = env.storage().instance().get(&DataKey::SpentToday).unwrap_or(0);
        if spent_day != today {
            spent = 0;
        }
        if spent + amount > policy.daily_cap {
            return Err(Error::OverDailyCap);
        }
        token::Client::new(&env, &policy.token).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        env.storage().instance().set(&DataKey::SpentDay, &today);
        env.storage().instance().set(&DataKey::SpentToday, &(spent + amount));
        env.events().publish((symbol_short!("pay"), to), amount);
        Ok(())
    }

    /// Owner kill-switch.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        policy.paused = paused;
        env.storage().instance().set(&DataKey::Policy, &policy);
        env.events().publish((symbol_short!("paused"),), paused);
        Ok(())
    }

    /// Owner replaces caps / allowlist / expiry / agent. Token and owner
    /// are immutable so a policy update can never redirect the vault.
    pub fn update_policy(
        env: Env,
        agent: Address,
        per_tx_cap: i128,
        daily_cap: i128,
        allowlist: Vec<Address>,
        expires_at: u64,
    ) -> Result<(), Error> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        policy.agent = agent;
        policy.per_tx_cap = per_tx_cap;
        policy.daily_cap = daily_cap;
        policy.allowlist = allowlist;
        policy.expires_at = expires_at;
        validate(&policy)?;
        env.storage().instance().set(&DataKey::Policy, &policy);
        env.events()
            .publish((symbol_short!("policy"),), policy.daily_cap);
        Ok(())
    }

    pub fn policy(env: Env) -> Result<Policy, Error> {
        load_policy(&env)
    }

    pub fn spent_today(env: Env) -> i128 {
        let today = env.ledger().timestamp() / 86_400;
        let spent_day: u64 = env.storage().instance().get(&DataKey::SpentDay).unwrap_or(0);
        if spent_day != today {
            return 0;
        }
        env.storage().instance().get(&DataKey::SpentToday).unwrap_or(0)
    }

    pub fn remaining_today(env: Env) -> Result<i128, Error> {
        let policy = load_policy(&env)?;
        Ok(policy.daily_cap - Self::spent_today(env))
    }

    pub fn balance(env: Env) -> Result<i128, Error> {
        let policy = load_policy(&env)?;
        Ok(token::Client::new(&env, &policy.token).balance(&env.current_contract_address()))
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        token::StellarAssetClient,
        Address, Env,
    };

    struct Fixture {
        env: Env,
        merchant: Address,
        stranger: Address,
        contract_id: Address,
        token_id: Address,
    }

    fn setup() -> Fixture {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_700_000_000);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        let stranger = Address::generate(&env);
        let token_admin = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        let contract_id = env.register(Treasury, ());
        let client = TreasuryClient::new(&env, &contract_id);
        client.init(&Policy {
            owner,
            agent,
            token: token_id.clone(),
            per_tx_cap: 100,
            daily_cap: 150,
            allowlist: Vec::from_array(&env, [merchant.clone()]),
            expires_at: 0,
            paused: false,
        });
        StellarAssetClient::new(&env, &token_id).mint(&contract_id, &1_000);
        Fixture { env, merchant, stranger, contract_id, token_id }
    }

    #[test]
    fn pay_within_policy_and_all_rejections() {
        let f = setup();
        let client = TreasuryClient::new(&f.env, &f.contract_id);
        // Happy path inside the fence.
        client.pay(&f.merchant, &100);
        assert_eq!(client.spent_today(), 100);
        assert_eq!(client.remaining_today(), 50);
        assert_eq!(client.balance(), 900);
        // Not allowlisted.
        assert_eq!(
            client.try_pay(&f.stranger, &10),
            Err(Ok(Error::NotAllowlisted))
        );
        // Over per-tx cap.
        assert_eq!(
            client.try_pay(&f.merchant, &101),
            Err(Ok(Error::OverPerTxCap))
        );
        // Over daily cap (100 + 60 > 150).
        assert_eq!(
            client.try_pay(&f.merchant, &60),
            Err(Ok(Error::OverDailyCap))
        );
        // Exactly the remaining daily budget still works.
        client.pay(&f.merchant, &50);
        assert_eq!(client.spent_today(), 150);
        assert_eq!(client.remaining_today(), 0);
    }

    #[test]
    fn daily_budget_resets_next_day() {
        let f = setup();
        let client = TreasuryClient::new(&f.env, &f.contract_id);
        client.pay(&f.merchant, &100);
        client.pay(&f.merchant, &50);
        assert!(client.try_pay(&f.merchant, &1).is_err());
        f.env.ledger().set_timestamp(1_700_000_000 + 86_400);
        assert_eq!(client.spent_today(), 0);
        client.pay(&f.merchant, &100);
        assert_eq!(client.spent_today(), 100);
    }

    #[test]
    fn pause_and_expiry_block_payments() {
        let f = setup();
        let client = TreasuryClient::new(&f.env, &f.contract_id);
        client.set_paused(&true);
        assert_eq!(client.try_pay(&f.merchant, &10), Err(Ok(Error::Paused)));
        client.set_paused(&false);
        client.pay(&f.merchant, &10);
        // Expire the policy in the past via owner update.
        let p = client.policy();
        client.update_policy(
            &p.agent,
            &p.per_tx_cap,
            &p.daily_cap,
            &p.allowlist,
            &(1_700_000_000 - 1),
        );
        assert_eq!(client.try_pay(&f.merchant, &10), Err(Ok(Error::Expired)));
    }

    #[test]
    fn invalid_policy_and_double_init_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let contract_id = env.register(Treasury, ());
        let client = TreasuryClient::new(&env, &contract_id);
        let bad = Policy {
            owner: owner.clone(),
            agent: agent.clone(),
            token: token_id.clone(),
            per_tx_cap: 200,
            daily_cap: 100, // daily < per-tx
            allowlist: Vec::from_array(&env, [merchant.clone()]),
            expires_at: 0,
            paused: false,
        };
        assert_eq!(client.try_init(&bad), Err(Ok(Error::InvalidPolicy)));
        let good = Policy { per_tx_cap: 100, daily_cap: 150, ..bad };
        client.init(&good);
        assert_eq!(
            client.try_init(&good),
            Err(Ok(Error::AlreadyInitialized))
        );
    }
}
