use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, patch, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::analytics::{ANALYTICS, Event};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{Cell, Database, Parameter, SqlDialect};
use molecule_api::entitlements::invalidate_cached_plan;
use molecule_api::payments::{
    PAYMENTS, PLANS, PaymentError, VerificationFlow, VerifiedSubscription,
};
use molecule_api::rate_limit::{Override, Throttle, throttle};
use molecule_api::resource::Error;
use molecule_api::secrets::Definitions;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{NewRecord, PaymentRecords, RecordError};

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct UserColumnTypes {
    pub(crate) id_uuid: bool,
    pub(crate) updated_at_timestamp: bool,
    pub(crate) plan_expires_at_timestamp: bool,
}

impl UserColumnTypes {
    async fn detect(database: &dyn Database) -> Self {
        if database.sql_dialect() != SqlDialect::Postgres {
            return Self::default();
        }
        let Ok(result) = database
            .query(
                "SELECT attname::text AS name, format_type(atttypid, atttypmod) AS kind \
                 FROM pg_attribute \
                 WHERE attrelid = 'users'::regclass AND attnum > 0 AND NOT attisdropped \
                 AND attname IN ('id', 'updatedAt', 'planExpiresAt')",
                &[],
            )
            .await
        else {
            return Self::default();
        };
        let mut types = Self::default();
        for row in result.rows {
            let (Some(Cell::Text(name)), Some(Cell::Text(kind))) =
                (row.get("name"), row.get("kind"))
            else {
                continue;
            };
            let lower = kind.to_ascii_lowercase();
            match name.as_str() {
                "id" => types.id_uuid = lower == "uuid",
                "updatedAt" => types.updated_at_timestamp = lower.starts_with("timestamp"),
                "planExpiresAt" => types.plan_expires_at_timestamp = lower.starts_with("timestamp"),
                _ => {}
            }
        }
        types
    }

    pub(crate) fn id_param<'a>(&self, user: Uuid, text: &'a str) -> Parameter<'a> {
        if self.id_uuid {
            Parameter::Uuid(user)
        } else {
            Parameter::Text(text)
        }
    }

    pub(crate) fn updated_at_param<'a>(&self, ts: DateTime<Utc>, text: &'a str) -> Parameter<'a> {
        if self.updated_at_timestamp {
            Parameter::Timestamp(ts)
        } else {
            Parameter::Text(text)
        }
    }

    pub(crate) fn plan_expires_at_param<'a>(
        &self,
        ts: DateTime<Utc>,
        text: &'a str,
    ) -> Parameter<'a> {
        if self.plan_expires_at_timestamp {
            Parameter::Timestamp(ts)
        } else {
            Parameter::Text(text)
        }
    }
}

pub(crate) struct Verification {
    pub(crate) bonds: Arc<Registry>,
    pub(crate) records: Arc<PaymentRecords>,
    pub(crate) user_columns: UserColumnTypes,
}

/// Resolve a route `:id` segment (`"me"` or UUID string) against the authenticated `user`.
pub(crate) fn resolve_user_id(raw: &str, authenticated: Uuid) -> Result<Uuid, Error> {
    if raw == "me" {
        return Ok(authenticated);
    }
    let parsed = Uuid::parse_str(raw).map_err(|_| Error::not_found())?;
    if parsed != authenticated {
        return Err(Error::not_found());
    }
    Ok(authenticated)
}

/// Mount subscription checkout verification, plan updates, billing portal, and webhooks alongside user routes.
/// Payment ownership and the new user's plan are committed in one database transaction.
pub async fn verification_router(
    auth: Auth,
    bonds: Arc<Registry>,
    records: Arc<PaymentRecords>,
) -> Result<Router, RecordError> {
    // Rust databases created before billing need the optional plan columns.
    for (select, alter) in [
        (
            r#"SELECT users."planKey" FROM users LIMIT 0"#,
            r#"ALTER TABLE users ADD COLUMN "planKey" TEXT"#,
        ),
        (
            r#"SELECT users."planExpiresAt" FROM users LIMIT 0"#,
            r#"ALTER TABLE users ADD COLUMN "planExpiresAt" TEXT"#,
        ),
        (
            r#"SELECT users."planAutoRenews" FROM users LIMIT 0"#,
            r#"ALTER TABLE users ADD COLUMN "planAutoRenews" BOOLEAN NOT NULL DEFAULT FALSE"#,
        ),
    ] {
        let database = &records.database;
        if database.query(select, &[]).await.is_err() {
            if let Err(error) = database.query(alter, &[]).await {
                // Another worker may have finished the same migration after the read.
                if database.query(select, &[]).await.is_err() {
                    return Err(error.into());
                }
            }
        }
    }
    let user_columns = UserColumnTypes::detect(records.database.as_ref()).await;
    records
        .database
        .schema_query("payment-notification-cursors", crate::notification::CURSORS)
        .await?;
    let billing_throttle = Throttle::for_resource_scope(Arc::clone(&bonds), "billing", |request| {
        request.extensions().get::<ResourceUser>().map(|u| u.0)
    })
    .with_overrides(Override {
        window_ms: NonZeroU32::new(15 * 60 * 1000),
        max: Some(10),
    });
    Ok(Router::new()
        .route(
            "/users/{id}/verify-payment/{provider}",
            get(verify).post(verify),
        )
        .route("/users/{id}/plan", patch(crate::subscription::update))
        .route(
            "/users/{id}/billing-portal/{provider}",
            post(crate::portal::open),
        )
        .route_layer(middleware::from_fn_with_state(billing_throttle, throttle))
        .route_layer(middleware::from_fn_with_state(auth, authenticate_resource))
        .route(
            "/users/payment-notification/{provider}",
            post(crate::notification::receive).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .with_state(Arc::new(Verification {
            bonds,
            records,
            user_columns,
        })))
}

#[derive(Deserialize)]
pub(crate) struct PaymentPath {
    pub(crate) id: String,
    pub(crate) provider: String,
}

#[derive(Default, Deserialize)]
struct RedirectQuery {
    #[serde(rename = "subscriptionId")]
    subscription_id: Option<String>,
    #[serde(rename = "subscription_id")]
    provider_subscription_id: Option<String>,
    token: Option<String>,
}

async fn verify(
    State(state): State<Arc<Verification>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(path): Path<PaymentPath>,
    Query(query): Query<RedirectQuery>,
    payload: Result<Json<Value>, JsonRejection>,
) -> Result<Json<Value>, Error> {
    resolve_user_id(&path.id, user)?;
    let name = path.provider.as_str();
    let user_id_str = user.to_string();
    let provider = state
        .bonds
        .get_named(PAYMENTS, name)
        .ok_or_else(|| not_configured(&state, name))?;
    let plans = state
        .bonds
        .get(PLANS)
        .ok_or_else(|| not_configured(&state, name))?;
    let body = payload.map_or(Value::Null, |Json(value)| value);
    let (verification, receipt) = match provider.verification_flow() {
        VerificationFlow::Subscription => {
            let id = body["subscriptionId"]
                .as_str()
                .or(query.subscription_id.as_deref())
                .or(query.provider_subscription_id.as_deref())
                .or(query.token.as_deref())
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    Error::new(
                        StatusCode::BAD_REQUEST,
                        "user.payment.subscriptionIdRequired",
                        "subscriptionId is required.",
                    )
                    .localized(Some(&state.bonds))
                })?;
            (provider.verify_subscription_for(user, id).await, None)
        }
        VerificationFlow::Receipt => {
            let receipt = body["receipt"].as_str().filter(|value| !value.is_empty());
            let plan_key = body["planKey"].as_str().filter(|value| !value.is_empty());
            let (Some(receipt), Some(plan_key)) = (receipt, plan_key) else {
                return Err(Error::new(
                    StatusCode::BAD_REQUEST,
                    "user.payment.receiptAndPlanRequired",
                    "Receipt and plan are required.",
                )
                .localized(Some(&state.bonds)));
            };
            let plan = plans
                .find(plan_key)
                .filter(|plan| {
                    plan.platform_key == name
                        && (!plan.platform_product_id.is_empty()
                            || !plan.platform_price_ids.is_empty())
                })
                .ok_or_else(|| {
                    Error::new(
                        StatusCode::BAD_REQUEST,
                        "user.payment.invalidPlan",
                        "Invalid plan.",
                    )
                    .localized(Some(&state.bonds))
                })?;
            let product_target = if !plan.platform_product_id.is_empty() {
                plan.platform_product_id.as_str()
            } else {
                plan.platform_price_ids[0].as_str()
            };
            let verification = provider
                .verify_receipt_for(user, receipt, product_target)
                .await;
            (verification, Some((receipt, plan)))
        }
    };
    let verified = verification
        .map_err(|error| match error {
            PaymentError::NotConfigured(reason) => {
                let definitions = Definitions::default();
                Error::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    reason.error_key(),
                    reason.describe(&definitions),
                )
            }
            PaymentError::Unsupported => not_configured(&state, name),
            PaymentError::InvalidInput => {
                track_payment(
                    &state,
                    &user_id_str,
                    "payment.verification_failed",
                    json!({ "provider": name, "reason": "invalid_input" }),
                );
                verification_failed(&state, name, StatusCode::BAD_REQUEST)
            }
            PaymentError::OwnershipMismatch => {
                track_payment(
                    &state,
                    &user_id_str,
                    "payment.verification_ownership_rejected",
                    json!({ "provider": name }),
                );
                ownership_mismatch(&state)
            }
            _ => {
                track_payment(
                    &state,
                    &user_id_str,
                    "payment.verification_failed",
                    json!({ "provider": name, "reason": "provider_error" }),
                );
                verification_failed(&state, name, StatusCode::INTERNAL_SERVER_ERROR)
            }
        })?
        .ok_or_else(|| {
            track_payment(
                &state,
                &user_id_str,
                "payment.verification_failed",
                json!({ "provider": name, "reason": "unverified" }),
            );
            verification_failed(&state, name, StatusCode::BAD_REQUEST)
        })?;
    let transaction_id = verified
        .transaction_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| verification_failed(&state, name, StatusCode::BAD_REQUEST))?;
    if receipt.is_none() {
        if let Err(error) = state.require_owner(user, name, &verified).await {
            track_payment(
                &state,
                &user_id_str,
                "payment.verification_ownership_rejected",
                json!({ "provider": name }),
            );
            return Err(error);
        }
    }
    if receipt.as_ref().is_some_and(|(_, plan)| {
        !plan.matches_product(&verified.product_id)
            && !verified
                .price_id
                .as_deref()
                .is_some_and(|id| plan.matches_product(id))
    }) {
        track_payment(
            &state,
            &user_id_str,
            "payment.verification_failed",
            json!({ "provider": name, "reason": "product_mismatch" }),
        );
        return Err(verification_failed(&state, name, StatusCode::BAD_REQUEST));
    }
    let plan = receipt
        .as_ref()
        .map(|(_, plan)| plan.clone())
        .or_else(|| {
            plans
                .find_by_provider_product(name, &verified.product_id)
                .or_else(|| {
                    verified
                        .price_id
                        .as_deref()
                        .and_then(|price| plans.find_by_provider_product(name, price))
                })
        })
        .ok_or_else(|| {
            Error::new(
                StatusCode::BAD_REQUEST,
                "user.payment.unknownPlan",
                "Unknown plan.",
            )
            .localized(Some(&state.bonds))
        })?;
    let now = Utc::now();
    let parsed_expiry = verified
        .expires_at
        .as_deref()
        .map(|at| DateTime::parse_from_rfc3339(at).map(|dt| dt.to_utc()));
    if let Some(result) = &parsed_expiry {
        match result {
            Ok(expiry) if *expiry > now => {}
            _ => {
                track_payment(
                    &state,
                    &user_id_str,
                    "payment.verification_failed",
                    json!({ "provider": name, "reason": "expired" }),
                );
                return Err(verification_failed(&state, name, StatusCode::BAD_REQUEST));
            }
        }
    }

    let records = &state.records;
    let mut transaction = records
        .database
        .begin()
        .await
        .map_err(|_| verification_failed(&state, name, StatusCode::INTERNAL_SERVER_ERROR))?;
    let claim_failed = |error| match error {
        RecordError::AlreadyClaimed => {
            track_payment(
                &state,
                &user_id_str,
                "payment.record_store_conflict",
                json!({ "provider": name }),
            );
            Error::new(
                StatusCode::FORBIDDEN,
                "user.payment.transactionAlreadyClaimed",
                "This purchase is already associated with another account.",
            )
            .localized(Some(&state.bonds))
        }
        _ => {
            track_payment(
                &state,
                &user_id_str,
                "payment.record_store_failed",
                json!({ "provider": name }),
            );
            verification_failed(&state, name, StatusCode::INTERNAL_SERVER_ERROR)
        }
    };
    if let Some((receipt, _)) = &receipt
        && let Some(identity) = provider.recurring_receipt(receipt, &verified)
    {
        records
            .claim_recurring_receipt_in(transaction.as_mut(), name, user, &identity)
            .await
            .map_err(claim_failed)?;
    }
    let stored_data = enrich_record_data(&verified);
    records
        .claim_in(
            transaction.as_mut(),
            NewRecord {
                user,
                platform: name,
                transaction: transaction_id,
                product: &verified.product_id,
                data: Some(&stored_data),
                receipt: receipt.as_ref().map(|(receipt, _)| *receipt),
            },
        )
        .await
        .map_err(claim_failed)?;
    let stamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut values = vec![
        (name_of("planKey"), Parameter::Text(&plan.plan_key)),
        (
            name_of("updatedAt"),
            state.user_columns.updated_at_param(now, &stamp),
        ),
    ];
    let mut props = json!({"planKey": plan.plan_key, "updatedAt": stamp});
    if let (Some(at), Some(Ok(expiry_dt))) = (verified.expires_at.as_deref(), parsed_expiry) {
        values.push((
            name_of("planExpiresAt"),
            state.user_columns.plan_expires_at_param(expiry_dt, at),
        ));
        props["planExpiresAt"] = json!(at);
    }
    if let Some(renews) = verified.auto_renews {
        values.push((name_of("planAutoRenews"), Parameter::Boolean(renews)));
        props["planAutoRenews"] = json!(renews);
    }
    let changed = DataStore::in_transaction(transaction.as_mut())
        .update_count(
            &name_of("users"),
            &[Filter {
                column: name_of("id"),
                comparison: Comparison::Equal(state.user_columns.id_param(user, &user_id_str)),
            }],
            &values,
        )
        .await
        .map_err(|_| unable_to_update(&state))?;
    if changed != 1 {
        return Err(unable_to_update(&state));
    }
    transaction
        .commit()
        .await
        .map_err(|_| unable_to_update(&state))?;
    invalidate_cached_plan(&state.bonds, &user_id_str);
    track_payment(
        &state,
        &user_id_str,
        "payment.record_stored",
        json!({ "provider": name, "planKey": plan.plan_key }),
    );
    track_payment(
        &state,
        &user_id_str,
        "payment.verified",
        json!({ "provider": name, "planKey": plan.plan_key }),
    );
    Ok(Json(json!({"props": props})))
}

fn enrich_record_data(verified: &VerifiedSubscription) -> Value {
    let mut data = match &verified.data {
        Value::Object(map) => map.clone(),
        _ => Map::new(),
    };
    if let Some(price_id) = verified.price_id.as_deref().filter(|id| !id.is_empty()) {
        data.entry("priceId".to_owned())
            .or_insert_with(|| Value::String(price_id.to_owned()));
    }
    Value::Object(data)
}

impl Verification {
    async fn require_owner(
        &self,
        user: Uuid,
        provider: &str,
        verified: &VerifiedSubscription,
    ) -> Result<(), Error> {
        let previous = self
            .records
            .find_by_user(user, provider)
            .await
            .map_err(|_| verification_failed(self, provider, StatusCode::INTERNAL_SERVER_ERROR))?;
        let existing = previous
            .as_ref()
            .and_then(|record| record.data["customerId"].as_str())
            .filter(|id| !id.is_empty());
        let customer = verified.data["customerId"]
            .as_str()
            .filter(|id| !id.is_empty());
        let reference = verified.data["clientReferenceId"]
            .as_str()
            .and_then(|id| Uuid::parse_str(id).ok());
        let owned = match existing {
            Some(existing) => customer == Some(existing),
            None => {
                customer.is_some()
                    && reference == Some(user)
                    && verified.data["viaCheckoutSession"] == true
            }
        };
        if owned {
            return Ok(());
        }
        Err(ownership_mismatch(self))
    }
}

fn track_payment(state: &Verification, user: &str, name: &'static str, properties: Value) {
    if let Some(analytics) = state.bonds.get(ANALYTICS) {
        let user = user.to_owned();
        let props = match properties {
            Value::Object(map) => Some(map),
            _ => None,
        };
        tokio::spawn(async move {
            let _ = analytics
                .track(Event {
                    user_id: Some(user),
                    name: name.to_owned(),
                    properties: props,
                    ..Event::default()
                })
                .await;
        });
    }
}

fn name_of(value: &str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn not_configured(state: &Verification, provider: &str) -> Error {
    Error::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "user.payment.verificationNotConfigured",
        format!("Payment verification is not configured for {provider}."),
    )
    .localized(Some(&state.bonds))
}

fn ownership_mismatch(state: &Verification) -> Error {
    Error::new(
        StatusCode::FORBIDDEN,
        "user.payment.subscriptionOwnershipMismatch",
        "This subscription does not belong to your account.",
    )
    .localized(Some(&state.bonds))
}

fn verification_failed(state: &Verification, provider: &str, status: StatusCode) -> Error {
    Error::new(
        status,
        "user.payment.verificationFailed",
        format!("Payment verification failed for {provider}."),
    )
    .localized(Some(&state.bonds))
}

fn unable_to_update(state: &Verification) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "resource.error.unableToUpdate",
        "Unable to update User.",
    )
    .localized(Some(&state.bonds))
}
