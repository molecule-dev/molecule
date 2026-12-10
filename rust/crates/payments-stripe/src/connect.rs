//! Stripe Connect account eligibility and onboarding requirements.

use molecule_api::payments::PaymentError;
use serde::{Deserialize, Serialize};

use crate::{Result, Stripe, validate_id};

/// The account fields applications need to decide whether to continue onboarding.
#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub id: String,
    pub charges_enabled: bool,
    pub payouts_enabled: bool,
    pub requirements_current: bool,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub account_type: Option<String>,
    pub currently_due: Vec<String>,
}

#[derive(Deserialize)]
struct Account {
    id: String,
    charges_enabled: Option<bool>,
    payouts_enabled: Option<bool>,
    #[serde(rename = "type")]
    account_type: Option<String>,
    requirements: Option<Requirements>,
}

#[derive(Deserialize)]
struct Requirements {
    currently_due: Option<Vec<String>>,
}

impl From<Account> for AccountStatus {
    fn from(account: Account) -> Self {
        let currently_due = account
            .requirements
            .and_then(|requirements| requirements.currently_due)
            .unwrap_or_default();
        Self {
            id: account.id,
            charges_enabled: account.charges_enabled.unwrap_or_default(),
            payouts_enabled: account.payouts_enabled.unwrap_or_default(),
            requirements_current: currently_due.is_empty(),
            account_type: account.account_type,
            currently_due,
        }
    }
}

impl Stripe {
    /// Read charge eligibility, payout eligibility, and current requirements for a connected account.
    pub async fn get_account_status(&self, account_id: &str) -> Result<AccountStatus> {
        validate_id(account_id, "acct_")?;
        let account: Account = self.get(&["v1", "accounts", account_id], &[]).await?;
        if account.id != account_id {
            return Err(PaymentError::OwnershipMismatch);
        }
        Ok(account.into())
    }

    /// Read the account associated with the configured Stripe API key.
    pub async fn get_platform_account_status(&self) -> Result<AccountStatus> {
        let account: Account = self.get(&["v1", "account"], &[]).await?;
        validate_id(&account.id, "acct_")?;
        Ok(account.into())
    }
}
