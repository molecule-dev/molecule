//! Signed provider notifications update entitlement records transactionally.

use std::sync::Arc;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::analytics::{ANALYTICS, Event};
use molecule_api::config::CONFIG;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{Cell, Parameter, ParameterType};
use molecule_api::entitlements::invalidate_cached_plan;
use molecule_api::payments::{
    NotificationAuthentication, NotificationEntitlement, PAYMENTS, PLANS, PaymentError,
    PaymentNotification, PlanService,
};
use molecule_api::resource::Error;
use molecule_api_auth::constant_time_equal;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    RecordError,
    records::{
        OwnedPaymentTarget, find_payment_target_by_customer_id, read_payment_target,
        receipt_payment, recurring_receipt_rows,
    },
    verification::Verification,
};

pub(crate) const CURSORS: &str = r#"CREATE TABLE IF NOT EXISTS "paymentNotificationCursors" (
    "platformKey" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "createdAt" BIGINT NOT NULL,
    "priority" BIGINT NOT NULL,
    "eventId" TEXT NOT NULL,
    PRIMARY KEY ("platformKey", "transactionId")
)"#;

const ADVANCE: &str = r#"INSERT INTO "paymentNotificationCursors"
    ("platformKey", "transactionId", "createdAt", "priority", "eventId")
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT ("platformKey", "transactionId") DO UPDATE SET
        "createdAt" = excluded."createdAt", "priority" = excluded."priority",
        "eventId" = excluded."eventId"
    WHERE "paymentNotificationCursors"."eventId" <> excluded."eventId" AND
        ("paymentNotificationCursors"."createdAt" < excluded."createdAt"
        OR ("paymentNotificationCursors"."createdAt" = excluded."createdAt"
        AND "paymentNotificationCursors"."priority" < excluded."priority"))
    RETURNING "transactionId""#;

enum Change {
    Renew {
        plan_key: String,
        product_id: String,
        expires_at: Option<(DateTime<Utc>, String)>,
        auto_renews: Option<bool>,
    },
    Revoke {
        plan_key: String,
    },
    Observe,
}

pub(crate) async fn receive(
    State(state): State<Arc<Verification>>,
    Path(provider): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let bond = state.bonds.get_named(PAYMENTS, &provider);
    let authentication = bond
        .as_ref()
        .map_or(NotificationAuthentication::SharedSecret, |bond| {
            bond.notification_authentication()
        });
    if authentication == NotificationAuthentication::SharedSecret
        && !authorized(&state, &headers, &uri)
    {
        return Error::new(
            StatusCode::UNAUTHORIZED,
            "user.error.webhookUnauthorized",
            "Unauthorized payment notification",
        )
        .localized(Some(&state.bonds))
        .into_response();
    }
    let Some(bond) = bond else {
        return "OK".into_response();
    };
    let Some(plans) = state.bonds.get(PLANS) else {
        return "OK".into_response();
    };
    let notice = match bond.verify_notification(&headers, &body).await {
        Ok(Some(notice)) => notice,
        Ok(None) | Err(PaymentError::Unsupported) => return "OK".into_response(),
        Err(PaymentError::Transport(_) | PaymentError::RecordsUnavailable) => {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        Err(_) if authentication == NotificationAuthentication::SignedWebhook => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"Invalid webhook event"})),
            )
                .into_response();
        }
        Err(_) => return "OK".into_response(),
    };
    match apply(&state, plans.as_ref(), &provider, &notice).await {
        Ok(Some((user, change))) => {
            let user = user.to_string();
            if !matches!(&change, Change::Observe) {
                invalidate_cached_plan(&state.bonds, &user);
            }
            emit(&state, provider, user, notice.event_type, change);
            "OK".into_response()
        }
        Ok(None) => "OK".into_response(),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

#[derive(Deserialize)]
struct SecretQuery {
    secret: Option<String>,
}

fn config_or_env(state: &Verification, key: &str) -> Option<String> {
    if let Some(config) = state.bonds.get(CONFIG) {
        return config.get(key).map(|value| value.expose().to_owned());
    }
    std::env::var(key).ok()
}

fn authorized(state: &Verification, headers: &HeaderMap, uri: &Uri) -> bool {
    if config_or_env(state, "PAYMENT_NOTIFICATION_REQUIRE_SECRET").as_deref() == Some("false") {
        return true;
    }
    let Some(expected) = config_or_env(state, "PAYMENT_NOTIFICATION_SECRET") else {
        return false;
    };
    if expected.is_empty() {
        return false;
    }
    if let Some(header) = headers
        .get("x-payment-notification-secret")
        .and_then(|header| header.to_str().ok())
        .filter(|header| !header.is_empty())
    {
        return constant_time_equal(&expected, header);
    }
    Query::<SecretQuery>::try_from_uri(uri)
        .ok()
        .and_then(|Query(query)| query.secret)
        .is_some_and(|secret| constant_time_equal(&expected, &secret))
}

async fn apply(
    state: &Verification,
    plans: &dyn PlanService,
    provider: &str,
    notice: &PaymentNotification,
) -> Result<Option<(Uuid, Change)>, RecordError> {
    let mut transaction = state.records.database.begin().await?;
    // Serialize changes before reading the payment product. A concurrent
    // cancellation must see the plan written by an earlier upgrade.
    let priority = match &notice.entitlement {
        NotificationEntitlement::Renew { .. } => 0,
        NotificationEntitlement::Observe => 1,
        NotificationEntitlement::Revoke => 2,
    };
    let identity = notice.recurring_receipt.as_ref();
    let reference = if let Some(value) = identity {
        value.reference.clone()
    } else if !notice.transaction_id.is_empty() {
        notice.transaction_id.clone()
    } else if let Some(customer) = notice.customer_id.as_deref().filter(|c| !c.is_empty()) {
        format!("customer:{customer}")
    } else {
        notice.id.clone()
    };
    let advanced = transaction
        .query(
            ADVANCE,
            &[
                Parameter::Text(provider),
                Parameter::Text(&reference),
                Parameter::Integer(notice.created_at),
                Parameter::Integer(priority),
                Parameter::Text(&notice.id),
            ],
        )
        .await?;
    if advanced.rows.is_empty() {
        transaction.rollback().await?;
        return Ok(None);
    }
    let target = if let Some(identity) = identity {
        let rows = recurring_receipt_rows(transaction.as_mut(), provider, identity).await?;
        receipt_payment(&rows, identity)?.map(|found| OwnedPaymentTarget {
            user: found.user,
            transaction: found.transaction.to_owned(),
            product: found.product.to_owned(),
            data: found.data,
        })
    } else {
        let exact = if !notice.transaction_id.is_empty() {
            let rows = transaction
                .query(
                    r#"SELECT "userId", "productId", "transactionId", data FROM payments WHERE "platformKey" = $1
                  AND "transactionId" = $2 AND (CAST($4 AS TEXT) IS NULL OR data ->> $3 = $4)"#,
                    &[
                        Parameter::Text(provider),
                        Parameter::Text(&notice.transaction_id),
                        Parameter::Text("customerId"),
                        notice
                            .customer_id
                            .as_deref()
                            .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                    ],
                )
                .await?
                .rows;
            rows.first()
                .map(read_payment_target)
                .transpose()?
                .map(|found| OwnedPaymentTarget {
                    user: found.user,
                    transaction: found.transaction.to_owned(),
                    product: found.product.to_owned(),
                    data: found.data,
                })
        } else {
            None
        };
        match exact {
            Some(found) => Some(found),
            None => match notice.customer_id.as_deref().filter(|c| !c.is_empty()) {
                Some(customer_id) => {
                    find_payment_target_by_customer_id(transaction.as_mut(), provider, customer_id)
                        .await?
                }
                None => None,
            },
        }
    };
    let Some(target) = target else {
        transaction.rollback().await?;
        return Ok(None);
    };
    let user = target.user;
    let user_key = user.to_string();
    let now = Utc::now();
    let change = match &notice.entitlement {
        NotificationEntitlement::Renew {
            product_id,
            price_id,
            expires_at,
            auto_renews,
        } => {
            let matched_plan = product_id
                .as_deref()
                .and_then(|id| plans.find_by_provider_product(provider, id))
                .or_else(|| {
                    price_id
                        .as_deref()
                        .and_then(|id| plans.find_by_provider_product(provider, id))
                })
                .or_else(|| plans.find_by_provider_product(provider, &target.product));
            let parsed_expiry = match expires_at.as_deref() {
                Some(at) => match DateTime::parse_from_rfc3339(at).ok().filter(|dt| *dt > now) {
                    Some(dt) => {
                        let utc = dt.to_utc();
                        let iso = utc.to_rfc3339_opts(SecondsFormat::Millis, true);
                        Some(Some((utc, iso)))
                    }
                    None => None,
                },
                // Lifetime / non-renewing purchase without expiry date remains active.
                None => Some(None),
            };
            match (matched_plan, parsed_expiry) {
                (Some(plan), Some(expiry)) => {
                    let stored_product = [
                        plan.platform_product_id.as_str(),
                        product_id.as_deref().unwrap_or_default(),
                        price_id.as_deref().unwrap_or_default(),
                        target.product.as_str(),
                    ]
                    .into_iter()
                    .find(|id| !id.is_empty())
                    .unwrap_or_default()
                    .to_owned();
                    Change::Renew {
                        plan_key: plan.plan_key,
                        product_id: stored_product,
                        expires_at: expiry,
                        auto_renews: *auto_renews,
                    }
                }
                _ => Change::Observe,
            }
        }
        NotificationEntitlement::Revoke => {
            let resolved = plans
                .find_by_provider_product(provider, &target.product)
                .or_else(|| {
                    target.data["entitlementId"]
                        .as_str()
                        .and_then(|id| plans.find_by_provider_product(provider, id))
                })
                .or_else(|| {
                    target.data["priceId"]
                        .as_str()
                        .and_then(|id| plans.find_by_provider_product(provider, id))
                });
            let plan_key = match resolved {
                Some(plan) => Some(plan.plan_key),
                None => {
                    let current = transaction
                        .query(
                            r#"SELECT "planKey" FROM users WHERE id = $1"#,
                            &[state.user_columns.id_param(user, &user_key)],
                        )
                        .await?;
                    current
                        .rows
                        .first()
                        .and_then(|row| match row.get("planKey") {
                            Some(Cell::Text(key)) if !key.is_empty() => Some(key.as_str()),
                            _ => None,
                        })
                        .and_then(|key| plans.find(key))
                        .filter(|plan| plan.platform_key == provider)
                        .map(|plan| plan.plan_key)
                }
            };
            plan_key.map_or(Change::Observe, |plan_key| Change::Revoke { plan_key })
        }
        NotificationEntitlement::Observe => Change::Observe,
    };
    let stamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let store = DataStore::in_transaction(transaction.as_mut());
    let mut filters = vec![Filter {
        column: name("id"),
        comparison: Comparison::Equal(state.user_columns.id_param(user, &user_key)),
    }];
    let changed = match &change {
        Change::Renew {
            plan_key,
            expires_at,
            auto_renews,
            ..
        } => {
            let mut updates = vec![
                (name("planKey"), Parameter::Text(plan_key)),
                (
                    name("updatedAt"),
                    state.user_columns.updated_at_param(now, &stamp),
                ),
            ];
            if let Some(auto_renews) = auto_renews {
                updates.push((name("planAutoRenews"), Parameter::Boolean(*auto_renews)));
            }
            if let Some((dt, iso)) = expires_at {
                updates.push((
                    name("planExpiresAt"),
                    state.user_columns.plan_expires_at_param(*dt, iso),
                ));
            }
            store
                .update_count(&name("users"), &filters, &updates)
                .await?
        }
        Change::Revoke { plan_key } => {
            filters.push(Filter {
                column: name("planKey"),
                comparison: Comparison::Equal(Parameter::Text(plan_key)),
            });
            store
                .update_count(
                    &name("users"),
                    &filters,
                    &[
                        (name("planKey"), Parameter::Text("")),
                        (name("planAutoRenews"), Parameter::Boolean(false)),
                        (
                            name("updatedAt"),
                            state.user_columns.updated_at_param(now, &stamp),
                        ),
                    ],
                )
                .await?
        }
        Change::Observe => 0,
    };
    if changed == 1
        && let Change::Renew { product_id, .. } = &change
        && !product_id.is_empty()
    {
        let owner_updated = store
            .update_count(
                &name("payments"),
                &[
                    Filter {
                        column: name("platformKey"),
                        comparison: Comparison::Equal(Parameter::Text(provider)),
                    },
                    Filter {
                        column: name("transactionId"),
                        comparison: Comparison::Equal(Parameter::Text(&target.transaction)),
                    },
                ],
                &[
                    (name("productId"), Parameter::Text(product_id)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ],
            )
            .await?;
        if owner_updated != 1 {
            return Err(RecordError::InvalidRecord);
        }
    }
    transaction.commit().await?;
    let applied = if changed == 1 {
        change
    } else {
        Change::Observe
    };
    Ok(Some((user, applied)))
}

fn name(value: &str) -> Identifier {
    Identifier::new(value).expect("fixed payment notification identifier")
}

fn emit(state: &Verification, provider: String, user: String, event_type: String, change: Change) {
    let Some(analytics) = state.bonds.get(ANALYTICS) else {
        return;
    };
    tokio::spawn(async move {
        let mut events = vec![(
            "payment.notification_received",
            json!({ "provider": provider, "type": event_type }),
        )];
        match change {
            Change::Renew { plan_key, .. } => events.push((
                "payment.subscription_renewed",
                json!({ "provider": provider, "planKey": plan_key }),
            )),
            Change::Revoke { .. } => events.push((
                "payment.subscription_canceled",
                json!({ "provider": provider, "type": event_type }),
            )),
            Change::Observe => {}
        }
        for (event, properties) in events {
            let _ = analytics
                .track(Event {
                    name: event.to_owned(),
                    user_id: Some(user.clone()),
                    properties: match properties {
                        Value::Object(properties) => Some(properties),
                        _ => None,
                    },
                    ..Event::default()
                })
                .await;
        }
    });
}
