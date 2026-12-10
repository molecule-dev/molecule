//! Stripe Connect account eligibility and webhook events.

use std::time::Duration;

use molecule_api::payments::PaymentError;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{Result, Stripe, validate_id, verify_webhook};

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

#[derive(Debug, Eq, PartialEq, Serialize)]
pub enum ConnectEventType {
    #[serde(rename = "account.updated")]
    AccountUpdated,
    #[serde(rename = "payout.created")]
    PayoutCreated,
    #[serde(rename = "transfer.created")]
    TransferCreated,
    #[serde(rename = "application_fee.refunded")]
    ApplicationFeeRefunded,
    #[serde(rename = "unknown")]
    Unknown,
}

#[derive(PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectWebhookEvent {
    #[serde(rename = "type")]
    pub kind: ConnectEventType,
    pub raw_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub data: Map<String, Value>,
}

/// Verify a raw Stripe request and dispatch its Connect event.
///
/// Supply an account override only from trusted application routing. Use
/// `None` to derive the account from the signed event data.
pub fn verify_connect_webhook(
    secret: &[u8],
    payload: &[u8],
    signature: &str,
    trusted_account: Option<&str>,
    now_unix: i64,
    tolerance: Duration,
) -> Result<ConnectWebhookEvent> {
    let verified = verify_webhook(secret, payload, signature, now_unix, tolerance)?;
    let kind = match verified.kind.as_str() {
        "account.updated" => ConnectEventType::AccountUpdated,
        "payout.created" => ConnectEventType::PayoutCreated,
        "transfer.created" => ConnectEventType::TransferCreated,
        "application_fee.refunded" => ConnectEventType::ApplicationFeeRefunded,
        _ => ConnectEventType::Unknown,
    };
    let data = match verified.data.object {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let resource_id = data.get("id").and_then(Value::as_str).map(str::to_owned);
    let account_id = trusted_account.or_else(|| data.get("account").and_then(Value::as_str));
    if let Some(account) = trusted_account {
        validate_id(account, "acct_")?;
    }
    Ok(ConnectWebhookEvent {
        kind,
        raw_type: verified.kind,
        resource_id,
        account_id: account_id.map(str::to_owned),
        data,
    })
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
