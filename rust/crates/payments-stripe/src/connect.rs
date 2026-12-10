//! Stripe Connect account eligibility and webhook events.

use std::{collections::BTreeMap, num::NonZeroU64, time::Duration};

use molecule_api::{http::HttpError, payments::PaymentError};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;

use crate::{Id, Result, Stripe, fields, metadata, redirect, validate_id, verify_webhook};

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

pub struct CreateTransfer {
    pub amount: NonZeroU64,
    pub currency: String,
    pub destination: String,
    pub source_transaction: Option<String>,
    pub transfer_group: Option<String>,
    pub metadata: BTreeMap<String, String>,
    pub idempotency_key: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub id: String,
    pub amount: u64,
    pub currency: String,
    pub destination: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer_group: Option<String>,
}

#[derive(Deserialize)]
struct TransferWire {
    id: String,
    amount: u64,
    currency: String,
    destination: Option<Id>,
    transfer_group: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PayoutMethod {
    Standard,
    Instant,
}

impl PayoutMethod {
    fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Instant => "instant",
        }
    }
}

pub struct CreatePayout {
    pub account_id: String,
    pub amount: NonZeroU64,
    pub currency: String,
    pub method: Option<PayoutMethod>,
    pub metadata: BTreeMap<String, String>,
    pub idempotency_key: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Payout {
    pub id: String,
    pub amount: u64,
    pub currency: String,
    pub status: String,
    #[serde(alias = "arrival_date")]
    pub arrival_date: u64,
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

    /// Transfer a positive amount in minor currency units to a connected account.
    pub async fn create_transfer(&self, options: CreateTransfer) -> Result<Transfer> {
        validate_id(&options.destination, "acct_")?;
        validate_currency(&options.currency)?;
        let mut form = fields([
            ("amount", options.amount.to_string()),
            ("currency", options.currency),
            ("destination", options.destination.clone()),
        ]);
        if let Some(source) = options.source_transaction {
            let prefix = if source.starts_with("py_") {
                "py_"
            } else {
                "ch_"
            };
            validate_id(&source, prefix)?;
            form.push(("source_transaction".to_owned(), source));
        }
        if let Some(group) = options.transfer_group {
            form.push(("transfer_group".to_owned(), group));
        }
        form.extend(metadata(&options.metadata, false));
        let transfer: TransferWire = self
            .post(
                &["v1", "transfers"],
                form,
                options.idempotency_key.as_deref(),
            )
            .await?;
        validate_id(&transfer.id, "tr_")?;
        if transfer.destination.as_ref().map(Id::as_str) != Some(options.destination.as_str()) {
            return Err(PaymentError::OwnershipMismatch);
        }
        Ok(Transfer {
            id: transfer.id,
            amount: transfer.amount,
            currency: transfer.currency,
            destination: options.destination,
            transfer_group: transfer.transfer_group,
        })
    }

    /// Issue a payout from the connected account's Stripe balance.
    pub async fn create_payout(&self, options: CreatePayout) -> Result<Payout> {
        validate_currency(&options.currency)?;
        let mut form = fields([
            ("amount", options.amount.to_string()),
            ("currency", options.currency),
        ]);
        if let Some(method) = options.method {
            form.push(("method".to_owned(), method.as_str().to_owned()));
        }
        form.extend(metadata(&options.metadata, false));
        let payout: Payout = self
            .post_with_account(
                &["v1", "payouts"],
                form,
                options.idempotency_key.as_deref(),
                Some(&options.account_id),
            )
            .await?;
        validate_id(&payout.id, "po_")?;
        Ok(payout)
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

fn validate_currency(value: &str) -> Result<()> {
    if value.len() != 3 || !value.bytes().all(|byte| byte.is_ascii_lowercase()) {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}
