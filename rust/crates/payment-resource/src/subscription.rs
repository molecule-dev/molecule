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
    secrets::Definitions,
};
use molecule_api_auth::ResourceUser;
use serde_json::{Map, Value, json};

use crate::verification::{Verification, resolve_user_id};

pub(crate) async fn update(
    State(state): State<Arc<Verification>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> Result<Response, Error> {
    resolve_user_id(&id, user)?;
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
            &[state.user_columns.id_param(user, &user_key)],
        )
        .await
        .map_err(|_| update_failed(&state))?;
    let current = current.rows.first().ok_or_else(|| user_not_found(&state))?;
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
    let mut selected_platform = String::new();
    let (plan, fields) = if let Some(catalog) = state.bonds.get(PLANS) {
        let plan = catalog.find(requested).ok_or_else(|| {
            Error::new(
                StatusCode::BAD_REQUEST,
                "user.error.invalidPlan",
                "Invalid plan.",
            )
            .localized(Some(&state.bonds))
        })?;
        selected_platform = plan.platform_key.clone();
        let downgrade = plan.platform_key.is_empty() && plan.plan_key.is_empty();
        let provider = state.bonds.get_named(PAYMENTS, &plan.platform_key);
        let checkout = provider
            .as_ref()
            .and_then(|provider| provider.billing().checkout);
        if !downgrade && checkout.is_none() {
            return Err(activation_required(&state));
        }
        let previous = catalog.find(current_key.unwrap_or_default());
        let previous_product = previous
            .as_ref()
            .filter(|prev| !prev.platform_product_id.is_empty())
            .map(|prev| prev.platform_product_id.as_str());
        if let Some(previous) = &previous
            && !previous.platform_key.is_empty()
            && previous.platform_key != plan.platform_key
            && let Some(bond) = state.bonds.get_named(PAYMENTS, &previous.platform_key)
            && let Some(cancel) = bond.billing().cancellation
        {
            cancel
                .cancel(user)
                .await
                .map_err(|err| provider_error(&state, err))?;
        }
        if let Some(checkout) = checkout.filter(|_| !downgrade) {
            match checkout
                .checkout_plan_change(
                    user,
                    &plan.platform_product_id,
                    previous_product,
                    optional_quantity(&body["quantity"]),
                )
                .await
                .map_err(|err| provider_error(&state, err))?
            {
                SubscriptionChange::Checkout { url } => {
                    track(
                        &state,
                        &user_key,
                        "user.plan_checkout_created",
                        requested,
                        current_key,
                        &selected_platform,
                    );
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
                SubscriptionChange::Unchanged => {
                    track(
                        &state,
                        &user_key,
                        "user.plan_update_failed",
                        requested,
                        current_key,
                        &selected_platform,
                    );
                    return Err(subscription_failed(&state));
                }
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
        )
        .localized(Some(&state.bonds)));
    };

    let now = Utc::now();
    let stamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut props = json!({"planKey":plan,"updatedAt":stamp});
    let mut values = vec![
        (name("planKey"), Parameter::Text(&plan)),
        (
            name("updatedAt"),
            state.user_columns.updated_at_param(now, &stamp),
        ),
    ];
    let parsed_expiry = fields
        .expires_at
        .as_deref()
        .map(|expires| DateTime::parse_from_rfc3339(expires).map(|dt| (dt.to_utc(), expires)))
        .transpose()
        .map_err(|_| update_failed(&state))?;
    if let Some((dt, expires)) = parsed_expiry {
        values.push((
            name("planExpiresAt"),
            state.user_columns.plan_expires_at_param(dt, expires),
        ));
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
                comparison: Comparison::Equal(state.user_columns.id_param(user, &user_key)),
            }],
            &values,
        )
        .await
        .map_err(|_| update_failed(&state))?;
    if updated != 1 {
        return Err(user_not_found(&state));
    }
    invalidate_cached_plan(&state.bonds, &user_key);
    track(
        &state,
        &user_key,
        "user.plan_updated",
        requested,
        current_key,
        &selected_platform,
    );
    Ok(Json(json!({"props":props})).into_response())
}

fn optional_quantity(value: &Value) -> Option<NonZeroU32> {
    let number = match value {
        Value::Null => return None,
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => coerce_numeric_text(text),
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        _ => return None,
    };
    if !number.is_finite() {
        return None;
    }
    NonZeroU32::new(number.floor().clamp(1.0, 1000.0) as u32)
}

fn name(value: &str) -> Identifier {
    Identifier::new(value).expect("constant subscription field")
}

fn user_not_found(state: &Verification) -> Error {
    Error::new(StatusCode::NOT_FOUND, "user.error.notFound", "Not found.")
        .localized(Some(&state.bonds))
}

fn activation_required(state: &Verification) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "user.error.subscriptionActivationRequiresVerification",
        "Subscription activation must go through receipt verification — use POST /users/:id/verify-payment/:provider.",
    )
    .localized(Some(&state.bonds))
}

fn update_failed(state: &Verification) -> Error {
    Error::failed("user.error.failedToUpdatePlan", "Failed to update plan.")
        .localized(Some(&state.bonds))
}

fn subscription_failed(state: &Verification) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "user.error.failedToUpdateSubscription",
        "Failed to update subscription.",
    )
    .localized(Some(&state.bonds))
}

fn provider_error(state: &Verification, error: PaymentError) -> Error {
    match error {
        PaymentError::NotConfigured(reason) => {
            let definitions = Definitions::default();
            Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                reason.error_key(),
                reason.describe(&definitions),
            )
        }
        PaymentError::Transport(HttpError::Rejected(400 | 402)) | PaymentError::InvalidInput => {
            subscription_failed(state)
        }
        _ => update_failed(state),
    }
}

fn track(
    state: &Verification,
    user: &str,
    event: &'static str,
    requested: &str,
    previous: Option<&str>,
    platform: &str,
) {
    if let Some(analytics) = state.bonds.get(ANALYTICS) {
        let user = user.to_owned();
        let requested = requested.to_owned();
        let previous = previous.map(str::to_owned);
        let platform = platform.to_owned();
        tokio::spawn(async move {
            let mut props = Map::new();
            props.insert("newPlanKey".to_owned(), Value::String(requested));
            if let Some(prev) = previous {
                props.insert("previousPlanKey".to_owned(), Value::String(prev));
            }
            if !platform.is_empty() {
                props.insert("platformKey".to_owned(), Value::String(platform));
            }
            let _ = analytics
                .track(Event {
                    user_id: Some(user),
                    name: event.to_owned(),
                    properties: Some(props),
                    ..Event::default()
                })
                .await;
        });
    }
}
