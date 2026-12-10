//! Recheck Pub/Sub purchase notifications against the configured Publisher API.

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use http::Method;
use molecule_api::{
    http::HttpError,
    payments::{NotificationEntitlement, PaymentError, PaymentNotification, RecurringReceipt},
};
use molecule_api_http::{accepted, json};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{GooglePlay, grants_entitlement, order_id, subscription_item};

#[derive(Deserialize)]
struct Push {
    message: Message,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    message_id: Option<String>,
    #[serde(rename = "message_id")]
    alternate_message_id: Option<String>,
    publish_time: Option<String>,
    #[serde(rename = "publish_time")]
    alternate_publish_time: Option<String>,
    data: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeveloperNotice {
    package_name: Option<String>,
    event_time_millis: Option<String>,
    test_notification: Option<Value>,
    subscription_notification: Option<Subscription>,
    one_time_product_notification: Option<Product>,
    voided_purchase_notification: Option<VoidedPurchase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    notification_type: u16,
    purchase_token: String,
    subscription_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Product {
    notification_type: u16,
    purchase_token: String,
    sku: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoidedPurchase {
    purchase_token: String,
    order_id: String,
    product_type: Option<u16>,
    refund_type: Option<u16>,
}

impl GooglePlay {
    pub(crate) async fn verify_rtdn(
        &self,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let push: Push = serde_json::from_slice(body).map_err(|_| PaymentError::InvalidEvent)?;
        let Message {
            message_id,
            alternate_message_id,
            publish_time,
            alternate_publish_time,
            data,
        } = push.message;
        let notice: DeveloperNotice = if let Some(encoded) = data.as_str() {
            let decoded = STANDARD
                .decode(encoded)
                .or_else(|_| STANDARD_NO_PAD.decode(encoded))
                .map_err(|_| PaymentError::InvalidEvent)?;
            serde_json::from_slice(&decoded).map_err(|_| PaymentError::InvalidEvent)?
        } else {
            serde_json::from_value(data).map_err(|_| PaymentError::InvalidEvent)?
        };
        if notice.test_notification.is_some()
            || notice.package_name.is_some_and(|name| name != self.package)
        {
            return Ok(None);
        }
        let id = message_id
            .or(alternate_message_id)
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or(PaymentError::InvalidEvent)?;
        let created_at = notice
            .event_time_millis
            .as_deref()
            .and_then(|time| time.parse().ok())
            .or_else(|| {
                DateTime::parse_from_rfc3339(publish_time.or(alternate_publish_time).as_deref()?)
                    .ok()
                    .map(|time| time.timestamp_millis())
            })
            .filter(|time| *time > 0 && *time <= Utc::now().timestamp_millis() + 300_000)
            .ok_or(PaymentError::InvalidEvent)?;
        match (
            notice.subscription_notification,
            notice.one_time_product_notification,
            notice.voided_purchase_notification,
        ) {
            (Some(subscription), None, None) => {
                self.subscription_notice(id, created_at, subscription).await
            }
            (None, Some(product), None) => self.product_notice(id, created_at, product).await,
            (None, None, Some(voided)) => self.voided_notice(id, created_at, voided).await,
            _ => Ok(None),
        }
    }

    async fn subscription_notice(
        &self,
        id: String,
        created_at: i64,
        request: Subscription,
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let (event, terminal) = match request.notification_type {
            1 | 2 | 4 | 7 => ("renewed", false),
            3 => ("unsubscribed", false),
            5 => ("on_hold", false),
            6 => ("grace_period", false),
            8 => ("price_change", false),
            9 => ("deferred", false),
            10 | 11 => ("paused", false),
            12 => ("revoked", true),
            13 => ("expired", true),
            _ => return Ok(None),
        };
        super::validate_product(&request.subscription_id)?;
        let Some(purchase) = self.read_subscription(&request.purchase_token).await? else {
            return Ok(None);
        };
        let Some(line) = subscription_item(&purchase, &request.subscription_id) else {
            return Ok(None);
        };
        let Some(transaction) = order_id(&purchase, line) else {
            return Ok(None);
        };
        let expiry = line["expiryTime"].as_str();
        let eligible = grants_entitlement(&purchase, expiry);
        let ended = purchase["subscriptionState"].as_str() == Some("SUBSCRIPTION_STATE_EXPIRED")
            || expiry
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .is_some_and(|date| date <= Utc::now());
        let matches_state = if terminal {
            !eligible && ended
        } else {
            eligible
        };
        if !matches_state {
            return Ok(None);
        }
        let entitlement = if terminal {
            NotificationEntitlement::Revoke
        } else {
            NotificationEntitlement::Renew {
                product_id: Some(request.subscription_id),
                price_id: None,
                expires_at: expiry
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                    .map(|at| at.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true)),
                auto_renews: line["autoRenewingPlan"]["autoRenewEnabled"].as_bool() == Some(true),
            }
        };
        Ok(Some(PaymentNotification {
            id,
            created_at,
            event_type: event.to_owned(),
            transaction_id: transaction.to_owned(),
            customer_id: Some(purchase_fingerprint(&request.purchase_token)),
            recurring_receipt: Some(recurring_receipt(transaction, &request.purchase_token)),
            entitlement,
        }))
    }

    async fn product_notice(
        &self,
        id: String,
        created_at: i64,
        request: Product,
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let (event_type, state, entitlement) = match request.notification_type {
            1 => ("purchased", 0, NotificationEntitlement::Observe),
            2 => ("canceled", 1, NotificationEntitlement::Revoke),
            _ => return Ok(None),
        };
        let Some(purchase) = self
            .read_product(&request.sku, &request.purchase_token)
            .await?
        else {
            return Ok(None);
        };
        let Some(transaction) = purchase["orderId"].as_str().filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        if purchase["purchaseState"].as_u64() != Some(state) {
            return Ok(None);
        }
        if state == 0 && purchase["acknowledgementState"].as_u64() != Some(1) {
            let _ = self
                .acknowledge_product(&request.sku, &request.purchase_token)
                .await;
        }
        Ok(Some(PaymentNotification {
            id,
            created_at,
            event_type: event_type.to_owned(),
            transaction_id: transaction.to_owned(),
            customer_id: Some(purchase_fingerprint(&request.purchase_token)),
            recurring_receipt: None,
            entitlement,
        }))
    }

    async fn voided_notice(
        &self,
        id: String,
        created_at: i64,
        request: VoidedPurchase,
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        super::validate_token(&request.purchase_token)?;
        if request.refund_type.is_some_and(|kind| kind != 1)
            || request.order_id.is_empty()
            || request.order_id.len() > 256
        {
            return Ok(None);
        }
        let now = Utc::now().timestamp_millis();
        let oldest = now - Duration::days(30).num_milliseconds();
        if created_at < oldest {
            return Ok(None);
        }
        let start = (created_at - Duration::days(1).num_milliseconds())
            .max(oldest)
            .to_string();
        let end = (created_at + Duration::hours(1).num_milliseconds())
            .min(now)
            .to_string();
        let mut next = None;
        // Keep authenticated callbacks bounded. If a window contains more
        // pages, report a retryable failure and leave the account unchanged.
        for _ in 0..3 {
            let mut query = vec![
                ("type", "1"),
                ("startTime", start.as_str()),
                ("endTime", end.as_str()),
                ("maxResults", "1000"),
                ("includeQuantityBasedPartialRefund", "false"),
            ];
            if let Some(token) = next.as_deref() {
                query.push(("token", token));
            }
            let response = self
                .call(Method::GET, &["purchases", "voidedpurchases"], &query)
                .await?;
            let data: Value = json(accepted(response)?).await?;
            let verified = data["voidedPurchases"].as_array().is_some_and(|orders| {
                orders.iter().any(|order| {
                    order["orderId"].as_str() == Some(request.order_id.as_str())
                        && order["purchaseToken"].as_str() == Some(request.purchase_token.as_str())
                        && order["voidedQuantity"].is_null()
                })
            });
            if verified {
                let is_subscription = request.product_type == Some(1);
                if is_subscription
                    && let Some(current) = self.read_subscription(&request.purchase_token).await?
                    && current["lineItems"].as_array().is_some_and(|lines| {
                        lines.iter().any(|line| {
                            order_id(&current, line).is_some_and(|id| id != request.order_id)
                                && grants_entitlement(&current, line["expiryTime"].as_str())
                        })
                    })
                {
                    return Ok(None);
                }
                let recurring_receipt = is_subscription
                    .then(|| recurring_receipt(&request.order_id, &request.purchase_token));
                return Ok(Some(PaymentNotification {
                    id,
                    created_at,
                    event_type: "refund".to_owned(),
                    transaction_id: request.order_id,
                    customer_id: Some(purchase_fingerprint(&request.purchase_token)),
                    recurring_receipt,
                    entitlement: NotificationEntitlement::Revoke,
                }));
            }
            next = data["tokenPagination"]["nextPageToken"]
                .as_str()
                .filter(|token| !token.is_empty() && token.len() <= 2048)
                .map(str::to_owned);
            if next.is_none() {
                return Ok(None);
            }
        }
        Err(HttpError::Unavailable.into())
    }
}

pub(crate) fn purchase_fingerprint(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

pub(crate) fn recurring_receipt(order: &str, token: &str) -> RecurringReceipt {
    let reference = order
        .rsplit_once("..")
        .filter(|(base, suffix)| {
            !base.is_empty()
                && !suffix.is_empty()
                && suffix.bytes().all(|byte| byte.is_ascii_digit())
        })
        .map_or(order, |(base, _)| base);
    RecurringReceipt {
        reference: reference.to_owned(),
        fingerprint: purchase_fingerprint(token),
    }
}
