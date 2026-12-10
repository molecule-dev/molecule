use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, patch, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::Parameter;
use molecule_api::entitlements::invalidate_cached_plan;
use molecule_api::payments::{
    PAYMENTS, PLANS, PaymentError, VerificationFlow, VerifiedSubscription,
};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{NewRecord, PaymentRecords, RecordError};

pub(crate) struct Verification {
    pub(crate) bonds: Arc<Registry>,
    pub(crate) records: Arc<PaymentRecords>,
}

/// Mount subscription checkout verification alongside user routes in the API.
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
    records
        .database
        .schema_query("payment-notification-cursors", crate::notification::CURSORS)
        .await?;
    Ok(Router::new()
        .route(
            "/users/{id}/verify-payment/{provider}",
            get(verify).post(verify),
        )
        .route("/users/{id}/plan", patch(crate::subscription::update))
        .route_layer(middleware::from_fn_with_state(auth, authenticate_resource))
        .route(
            "/users/payment-notification/{provider}",
            post(crate::notification::receive).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .with_state(Arc::new(Verification { bonds, records })))
}

#[derive(Deserialize)]
struct PaymentPath {
    id: Uuid,
    provider: String,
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
    if path.id != user {
        return Err(Error::not_found());
    }
    let name = path.provider.as_str();
    let provider = state
        .bonds
        .get_named(PAYMENTS, name)
        .ok_or_else(|| not_configured(name))?;
    let plans = state.bonds.get(PLANS).ok_or_else(|| not_configured(name))?;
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
                ));
            };
            let plan = plans
                .find(plan_key)
                .filter(|plan| plan.platform_key == name && !plan.platform_product_id.is_empty())
                .ok_or_else(|| {
                    Error::new(
                        StatusCode::BAD_REQUEST,
                        "user.payment.invalidPlan",
                        "Invalid plan.",
                    )
                })?;
            let verification = provider
                .verify_receipt_for(user, receipt, &plan.platform_product_id)
                .await;
            (verification, Some((receipt, plan)))
        }
    };
    let verified = verification
        .map_err(|error| match error {
            PaymentError::Unsupported => not_configured(name),
            PaymentError::InvalidInput => verification_failed(name, StatusCode::BAD_REQUEST),
            PaymentError::OwnershipMismatch => ownership_mismatch(),
            _ => verification_failed(name, StatusCode::INTERNAL_SERVER_ERROR),
        })?
        .ok_or_else(|| verification_failed(name, StatusCode::BAD_REQUEST))?;
    let transaction_id = verified
        .transaction_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| verification_failed(name, StatusCode::BAD_REQUEST))?;
    if receipt.is_none() {
        state.require_owner(user, name, &verified).await?;
    }
    if receipt.as_ref().is_some_and(|(_, plan)| {
        !plan.matches_product(&verified.product_id)
            && !verified
                .price_id
                .as_deref()
                .is_some_and(|id| plan.matches_product(id))
    }) {
        return Err(verification_failed(name, StatusCode::BAD_REQUEST));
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
        })?;
    let now = Utc::now();
    if verified
        .expires_at
        .as_ref()
        .is_some_and(|at| DateTime::parse_from_rfc3339(at).map_or(true, |expiry| expiry <= now))
    {
        return Err(verification_failed(name, StatusCode::BAD_REQUEST));
    }

    let records = &state.records;
    let mut transaction = records
        .database
        .begin()
        .await
        .map_err(|_| verification_failed(name, StatusCode::INTERNAL_SERVER_ERROR))?;
    let claim_failed = |error| match error {
        RecordError::AlreadyClaimed => Error::new(
            StatusCode::FORBIDDEN,
            "user.payment.transactionAlreadyClaimed",
            "This purchase is already associated with another account.",
        ),
        _ => verification_failed(name, StatusCode::INTERNAL_SERVER_ERROR),
    };
    if let Some((receipt, _)) = &receipt
        && let Some(identity) = provider.recurring_receipt(receipt, &verified)
    {
        records
            .claim_recurring_receipt_in(transaction.as_mut(), name, user, &identity)
            .await
            .map_err(claim_failed)?;
    }
    records
        .claim_in(
            transaction.as_mut(),
            NewRecord {
                user,
                platform: name,
                transaction: transaction_id,
                product: &verified.product_id,
                data: Some(&verified.data),
                receipt: receipt.as_ref().map(|(receipt, _)| *receipt),
            },
        )
        .await
        .map_err(claim_failed)?;
    let stamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut values = vec![
        (name_of("planKey"), Parameter::Text(&plan.plan_key)),
        (name_of("updatedAt"), Parameter::Text(&stamp)),
    ];
    let mut props = json!({"planKey": plan.plan_key, "updatedAt": stamp});
    if let Some(at) = verified.expires_at.as_deref() {
        values.push((name_of("planExpiresAt"), Parameter::Text(at)));
        props["planExpiresAt"] = json!(at);
    }
    if let Some(renews) = verified.auto_renews {
        values.push((name_of("planAutoRenews"), Parameter::Boolean(renews)));
        props["planAutoRenews"] = json!(renews);
    }
    let id = user.to_string();
    let changed = DataStore::in_transaction(transaction.as_mut())
        .update_count(
            &name_of("users"),
            &[Filter {
                column: name_of("id"),
                comparison: Comparison::Equal(Parameter::Text(&id)),
            }],
            &values,
        )
        .await
        .map_err(|_| unable_to_update())?;
    if changed != 1 {
        return Err(unable_to_update());
    }
    transaction.commit().await.map_err(|_| unable_to_update())?;
    invalidate_cached_plan(&state.bonds, &id);
    Ok(Json(json!({"props": props})))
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
            .map_err(|_| verification_failed(provider, StatusCode::INTERNAL_SERVER_ERROR))?;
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
        Err(ownership_mismatch())
    }
}

fn name_of(value: &str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn not_configured(provider: &str) -> Error {
    Error::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "user.payment.verificationNotConfigured",
        format!("Payment verification is not configured for {provider}."),
    )
}

fn ownership_mismatch() -> Error {
    Error::new(
        StatusCode::FORBIDDEN,
        "user.payment.subscriptionOwnershipMismatch",
        "This subscription does not belong to your account.",
    )
}

fn verification_failed(provider: &str, status: StatusCode) -> Error {
    Error::new(
        status,
        "user.payment.verificationFailed",
        format!("Payment verification failed for {provider}."),
    )
}

fn unable_to_update() -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "resource.error.unableToUpdate",
        "Unable to update User.",
    )
}
