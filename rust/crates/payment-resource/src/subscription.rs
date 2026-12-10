//! Account-scoped subscription plan changes.

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    analytics::{ANALYTICS, Event},
    data_store::{Comparison, DataStore, Filter, Identifier},
    database::{Cell, Parameter},
    entitlements::invalidate_cached_plan,
    http::HttpError,
    middleware::validation::coerce_numeric_text,
    payments::{PAYMENTS, PLANS, PaymentError, SubscriptionChange, UpdatedSubscription},
    resource::Error,
};
use molecule_api_auth::ResourceUser;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::verification::Verification;

pub(crate) async fn update(
    State(state): State<Arc<Verification>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<Uuid>,
    payload: Result<Json<Value>, JsonRejection>,
) -> Result<Response, Error> {
    if id != user {
        return Err(Error::not_found());
    }
    let body = payload.map_or(Value::Null, |Json(body)| body);
    let requested = body["planKey"].as_str().ok_or_else(|| {
        Error::new(
            StatusCode::BAD_REQUEST,
            "user.error.planKeyRequired",
            "Plan key is required.",
        )
        .localized(Some(&state.bonds))
    })?;
    let user_key = user.to_string();
    let current = state
        .records
        .database
        .query(
            r#"SELECT "planKey", "planExpiresAt" FROM users WHERE id = $1"#,
            &[Parameter::Text(&user_key)],
        )
        .await
        .map_err(|_| update_failed())?;
    let current = current.rows.first().ok_or_else(Error::not_found)?;
    let current_key = match current.get("planKey") {
        Some(Cell::Text(plan)) => Some(plan.as_str()),
        _ => None,
    };
    let paid_through = match current.get("planExpiresAt") {
        Some(Cell::Text(value)) => {
            DateTime::parse_from_rfc3339(value).is_ok_and(|value| value >= Utc::now())
        }
        _ => false,
    };
    let free = UpdatedSubscription {
        expires_at: None,
        auto_renews: Some(false),
    };
    let (plan, fields) = if let Some(catalog) = state.bonds.get(PLANS) {
        let plan = catalog.find(requested).ok_or_else(|| {
            Error::new(
                StatusCode::BAD_REQUEST,
                "user.error.invalidPlan",
                "Invalid plan.",
            )
            .localized(Some(&state.bonds))
        })?;
        let downgrade = plan.platform_key.is_empty() && plan.plan_key.is_empty();
        let provider = state.bonds.get_named(PAYMENTS, &plan.platform_key);
        let checkout = provider
            .as_ref()
            .and_then(|provider| provider.billing().checkout);
        if !downgrade && checkout.is_none() {
            return Err(activation_required(&state));
        }
        if let Some(previous) = catalog.find(current_key.unwrap_or_default())
            && !previous.platform_key.is_empty()
            && previous.platform_key != plan.platform_key
            && let Some(bond) = state.bonds.get_named(PAYMENTS, &previous.platform_key)
            && let Some(cancel) = bond.billing().cancellation
        {
            cancel.cancel(user).await.map_err(provider_error)?;
        }
        if let Some(checkout) = checkout.filter(|_| !downgrade) {
            match checkout
                .checkout_quantity(user, &plan.platform_product_id, quantity(&body["quantity"]))
                .await
                .map_err(provider_error)?
            {
                SubscriptionChange::Checkout { url } => {
                    track(&state, &user_key, "user.plan_checkout_created", requested);
                    return Ok(
                        (StatusCode::CREATED, Json(json!({"checkoutUrl":url}))).into_response()
                    );
                }
                SubscriptionChange::Updated { subscription } => (
                    plan.plan_key,
                    subscription.unwrap_or(UpdatedSubscription {
                        expires_at: None,
                        auto_renews: None,
                    }),
                ),
                SubscriptionChange::Unchanged => return Err(subscription_failed()),
            }
        } else {
            let key = paid_through
                .then_some(current_key)
                .flatten()
                .unwrap_or_default();
            (key.to_owned(), free)
        }
    } else if requested.is_empty() {
        (String::new(), free)
    } else {
        return Err(Error::new(
            StatusCode::BAD_REQUEST,
            "user.error.failedToUpdatePlan",
            "Failed to update plan.",
        ));
    };

    let stamp = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut props = json!({"planKey":plan,"updatedAt":stamp});
    let mut values = vec![
        (name("planKey"), Parameter::Text(&plan)),
        (name("updatedAt"), Parameter::Text(&stamp)),
    ];
    if let Some(expires) = fields.expires_at.as_deref() {
        DateTime::parse_from_rfc3339(expires).map_err(|_| update_failed())?;
        values.push((name("planExpiresAt"), Parameter::Text(expires)));
        props["planExpiresAt"] = json!(expires);
    }
    if let Some(renews) = fields.auto_renews {
        values.push((name("planAutoRenews"), Parameter::Boolean(renews)));
        props["planAutoRenews"] = json!(renews);
    }
    let updated = DataStore::new(state.records.database.clone())
        .update_count(
            &name("users"),
            &[Filter {
                column: name("id"),
                comparison: Comparison::Equal(Parameter::Text(&user_key)),
            }],
            &values,
        )
        .await
        .map_err(|_| update_failed())?;
    if updated != 1 {
        return Err(Error::not_found());
    }
    invalidate_cached_plan(&state.bonds, &user_key);
    track(&state, &user_key, "user.plan_updated", requested);
    Ok(Json(json!({"props":props})).into_response())
}

fn quantity(value: &Value) -> NonZeroU32 {
    let number = match value {
        Value::Number(number) => number.as_f64().unwrap_or(1.0),
        Value::String(text) => coerce_numeric_text(text),
        Value::Bool(value) => f64::from(u8::from(*value)),
        _ => 1.0,
    };
    if number.is_finite() {
        NonZeroU32::new(number.floor().clamp(1.0, 1000.0) as u32).unwrap_or(NonZeroU32::MIN)
    } else {
        NonZeroU32::MIN
    }
}

fn name(value: &str) -> Identifier {
    Identifier::new(value).expect("constant subscription field")
}

fn activation_required(state: &Verification) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "user.error.subscriptionActivationRequiresVerification",
        "Subscription activation must go through receipt verification — use POST /users/:id/verify-payment/:provider.",
    )
    .localized(Some(&state.bonds))
}

fn update_failed() -> Error {
    Error::failed("user.error.failedToUpdatePlan", "Failed to update plan.")
}

fn subscription_failed() -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "user.error.failedToUpdateSubscription",
        "Failed to update subscription.",
    )
}

fn provider_error(error: PaymentError) -> Error {
    match error {
        PaymentError::NotConfigured(reason) => Error::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "config.notConfigured",
            reason.to_string(),
        ),
        PaymentError::Transport(HttpError::Rejected(400 | 402)) | PaymentError::InvalidInput => {
            subscription_failed()
        }
        _ => update_failed(),
    }
}

fn track(state: &Verification, user: &str, event: &'static str, requested: &str) {
    if let Some(analytics) = state.bonds.get(ANALYTICS) {
        let user = user.to_owned();
        let requested = requested.to_owned();
        tokio::spawn(async move {
            let _ = analytics
                .track(Event {
                    user_id: Some(user),
                    name: event.to_owned(),
                    properties: Some(Map::from_iter([(
                        "newPlanKey".into(),
                        Value::String(requested),
                    )])),
                    ..Event::default()
                })
                .await;
        });
    }
}
