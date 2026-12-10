//! Stripe Connect account eligibility and webhook events.

use std::{collections::BTreeMap, time::Duration};

use molecule_api::{http::HttpError, payments::PaymentError};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;

use crate::{Result, Stripe, fields, metadata, redirect, validate_id, verify_webhook};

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

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ConnectedAccountType {
    Standard,
    Express,
    Custom,
}

impl ConnectedAccountType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Express => "express",
            Self::Custom => "custom",
        }
    }
}

#[derive(Default)]
pub struct BusinessProfile {
    pub name: Option<String>,
    pub url: Option<Url>,
    pub product_description: Option<String>,
    pub support_email: Option<String>,
    pub support_phone: Option<String>,
    pub mcc: Option<String>,
}

pub struct CreateConnectedAccount {
    pub account_type: ConnectedAccountType,
    pub country: String,
    pub email: String,
    pub business_profile: Option<BusinessProfile>,
    pub metadata: BTreeMap<String, String>,
    pub idempotency_key: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct ConnectedAccount {
    pub id: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AccountLinkType {
    Onboarding,
    Update,
}

impl AccountLinkType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Onboarding => "account_onboarding",
            Self::Update => "account_update",
        }
    }
}

pub struct CreateAccountLink {
    pub account_id: String,
    pub return_url: Url,
    pub refresh_url: Url,
    pub link_type: AccountLinkType,
    pub idempotency_key: Option<String>,
}

/// Stripe-hosted account onboarding or update link.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLink {
    pub url: Url,
    #[serde(alias = "expires_at")]
    pub expires_at: u64,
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
    /// Create a marketplace seller account with an optional retry key.
    pub async fn create_connected_account(
        &self,
        options: CreateConnectedAccount,
    ) -> Result<ConnectedAccount> {
        let mut form = fields([
            ("type", options.account_type.as_str().to_owned()),
            ("country", options.country),
            ("email", options.email),
        ]);
        if let Some(profile) = options.business_profile {
            if let Some(url) = &profile.url {
                redirect(url)?;
            }
            form.extend(
                [
                    ("name", profile.name),
                    ("url", profile.url.map(|url| url.to_string())),
                    ("product_description", profile.product_description),
                    ("support_email", profile.support_email),
                    ("support_phone", profile.support_phone),
                    ("mcc", profile.mcc),
                ]
                .into_iter()
                .filter_map(|(key, value)| {
                    value.map(|value| (format!("business_profile[{key}]"), value))
                }),
            );
        }
        form.extend(metadata(&options.metadata, false));
        let account: ConnectedAccount = self
            .post(
                &["v1", "accounts"],
                form,
                options.idempotency_key.as_deref(),
            )
            .await?;
        validate_id(&account.id, "acct_")?;
        Ok(account)
    }

    /// Create an expiring hosted onboarding or update link for a trusted account.
    pub async fn create_account_link(&self, options: CreateAccountLink) -> Result<AccountLink> {
        validate_id(&options.account_id, "acct_")?;
        redirect(&options.return_url)?;
        redirect(&options.refresh_url)?;
        let form = fields([
            ("account", options.account_id),
            ("return_url", options.return_url.to_string()),
            ("refresh_url", options.refresh_url.to_string()),
            ("type", options.link_type.as_str().to_owned()),
        ]);
        let link: AccountLink = self
            .post(
                &["v1", "account_links"],
                form,
                options.idempotency_key.as_deref(),
            )
            .await?;
        redirect(&link.url).map_err(|_| HttpError::InvalidResponse)?;
        if link.url.scheme() != "https" {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(link)
    }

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
