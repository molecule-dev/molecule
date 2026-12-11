//! Self-service billing portal session creation (`POST /users/:id/billing-portal/:provider`).

use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
};
use molecule_api::{
    analytics::{ANALYTICS, Event},
    payments::{AppOrigin, PAYMENTS, PaymentError},
    resource::Error,
    secrets::Definitions,
};
use molecule_api_auth::ResourceUser;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::verification::{PaymentPath, Verification, resolve_user_id};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortalBody {
    return_path: Option<String>,
    return_url: Option<String>,
}

pub(crate) async fn open(
    State(state): State<Arc<Verification>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(path): Path<PaymentPath>,
    payload: Result<Json<PortalBody>, JsonRejection>,
) -> Result<Json<Value>, Error> {
    resolve_user_id(&path.id, user)?;
    let provider_name = path.provider.trim();
    if provider_name.is_empty() {
        return Err(Error::new(
            StatusCode::BAD_REQUEST,
            "user.payment.providerRequired",
            "Payment provider is required.",
        )
        .localized(Some(&state.bonds)));
    }
    let Some(provider) = state.bonds.get_named(PAYMENTS, provider_name) else {
        return Err(portal_not_supported(&state, provider_name));
    };
    let Some(portal) = provider.billing().portal else {
        return Err(portal_not_supported(&state, provider_name));
    };
    let body = payload.map_or_else(|_| PortalBody::default(), |Json(body)| body);
    let return_url = AppOrigin::from_environment()
        .and_then(|origin| {
            origin.portal_url_from_env(body.return_path.as_deref(), body.return_url.as_deref())
        })
        .unwrap_or_else(|_| "http://localhost:3000".to_owned());

    match portal.portal(user, &return_url).await {
        Ok(Some(session)) if !session.url.is_empty() => {
            if let Some(analytics) = state.bonds.get(ANALYTICS) {
                let user_id = user.to_string();
                let provider = provider_name.to_owned();
                tokio::spawn(async move {
                    let _ = analytics
                        .track(Event {
                            name: "payment.portal_opened".to_owned(),
                            user_id: Some(user_id),
                            properties: Some(Map::from_iter([(
                                "provider".to_owned(),
                                Value::String(provider),
                            )])),
                            ..Event::default()
                        })
                        .await;
                });
            }
            Ok(Json(json!({ "id": session.id, "url": session.url })))
        }
        Ok(_) => Err(Error::new(
            StatusCode::NOT_FOUND,
            "user.payment.noBillingAccount",
            "No billing account found for this provider.",
        )
        .localized(Some(&state.bonds))),
        Err(PaymentError::NotConfigured(reason)) => {
            let definitions = Definitions::default();
            Err(Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                reason.error_key(),
                reason.describe(&definitions),
            ))
        }
        Err(_) => Err(Error::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "user.payment.portalFailed",
            format!("Failed to create billing portal session for {provider_name}."),
        )
        .localized(Some(&state.bonds))),
    }
}

fn portal_not_supported(state: &Verification, provider: &str) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "user.payment.portalNotSupported",
        format!("Billing portal is not supported by {provider}."),
    )
    .localized(Some(&state.bonds))
}
