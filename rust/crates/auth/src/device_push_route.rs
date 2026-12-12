use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    logger::{Entry, Level, Logger},
    push::PUSH,
};
use serde_json::{Map, Value, json};

use super::Inner;

pub(super) async fn public_key(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
) -> Response {
    let bonds = bonds
        .map(|Extension(bonds)| bonds)
        .unwrap_or_else(|| Arc::clone(&state.bonds));
    let Some(provider) = bonds.get(PUSH) else {
        return unavailable(Some(&bonds), StatusCode::NOT_FOUND);
    };
    match provider.fetch_public_key().await {
        Ok(Some(key)) if !key.is_empty() => Json(json!({ "publicKey": key })).into_response(),
        Ok(_) => unavailable(Some(&bonds), StatusCode::SERVICE_UNAVAILABLE),
        Err(error) => {
            let fields = Map::from_iter([("error".to_owned(), Value::String(error.to_string()))]);
            bonds.logger().emit(Entry {
                level: Level::Error,
                message: "device push public key: the push provider could not fetch its key",
                fields: &fields,
            });
            unavailable(Some(&bonds), StatusCode::SERVICE_UNAVAILABLE)
        }
    }
}

fn unavailable(bonds: Option<&Registry>, status: StatusCode) -> Response {
    const KEY: &str = "device.error.pushNotConfigured";
    const DEFAULT: &str = "Push notifications are not configured on this server.";
    let message = bonds.map_or_else(
        || DEFAULT.to_owned(),
        |bonds| {
            translate(
                bonds,
                KEY,
                None,
                TranslateOptions {
                    default_value: Some(DEFAULT),
                    ..TranslateOptions::default()
                },
            )
        },
    );
    (status, Json(json!({ "error": message, "errorKey": KEY }))).into_response()
}
