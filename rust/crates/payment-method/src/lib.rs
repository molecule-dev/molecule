//! Signed-in saved payment-method routes over a typed database and payment bond.

mod store;

use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    logger::{Entry, LOGGER, Level},
    payments::{
        PAYMENT_RECORD_SERVICE, PAYMENT_RECORDS, PAYMENTS, PaymentAccountLookup, PaymentProvider,
        SetupIntent,
    },
    rate_limit::{Throttle, throttle},
    resource::Error,
    secrets::{Definition, Definitions},
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use uuid::Uuid;

use store::SetupIntentError;
pub use store::{
    AttachPaymentMethodError, CUSTOMERS_TABLE_NAME, Dialect, PaymentMethodStore, SavedMethod,
    TABLE_NAME, VerifiedAttachment,
};

pub const PROVIDER_NAME: &str = "stripe";
pub const STRIPE_SECRET_KEY: &str = "STRIPE_SECRET_KEY";

/// Registers the payment-method resource secret definitions on `definitions`.
pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many([Definition {
        help_url: Some("https://dashboard.stripe.com/apikeys".to_owned()),
        example: Some("sk_test_...".to_owned()),
        ..Definition::required(
            STRIPE_SECRET_KEY,
            "Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.",
        )
    }]);
}

#[derive(Clone)]
pub struct PaymentMethods {
    store: PaymentMethodStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl PaymentMethods {
    pub fn new(store: PaymentMethodStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    /// Registers the payment-method resource secret definitions on `definitions`.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    pub fn router(&self) -> Router {
        let limit = Throttle::for_resource(self.registry.clone(), |request: &Request| {
            request.extensions().get::<ResourceUser>().map_or_else(
                || "payment-method:setup-intent".to_owned(),
                |user| format!("payment-method:setup-intent:{}", user.0),
            )
        });
        Router::new()
            .route(
                "/me/payment-methods/setup-intent",
                post(setup).route_layer(middleware::from_fn_with_state(limit, throttle)),
            )
            .route("/me/payment-methods", get(list))
            .route("/me/payment-methods/{id}/default", put(default))
            .route("/me/payment-methods/{id}", delete(remove))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    /// Verifies provider-side customer ownership and attaches a confirmed payment method for `user_id`.
    pub async fn attach_payment_method(
        &self,
        user_id: Uuid,
        provider_payment_method_id: &str,
    ) -> Result<SavedMethod, Error> {
        let Some(provider) = self.registry.get_named(PAYMENTS, PROVIDER_NAME) else {
            return Err(self.error(
                StatusCode::SERVICE_UNAVAILABLE,
                "paymentMethod.error.attachFailed",
                "A payment method provider is not configured.",
            ));
        };
        self.store
            .attach_payment_method(
                user_id,
                provider_payment_method_id,
                provider,
                self.payment_records(),
            )
            .await
            .map_err(|error| match error {
                AttachPaymentMethodError::NotConfigured(cfg) => Error::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "config.notConfigured",
                    cfg.to_string(),
                ),
                AttachPaymentMethodError::Unsupported => self.error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "paymentMethod.error.attachFailed",
                    "A payment method provider is not configured.",
                ),
                AttachPaymentMethodError::NotFound => self.not_found(),
                AttachPaymentMethodError::Failed => self.error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "paymentMethod.error.attachFailed",
                    "Failed to attach payment method",
                ),
            })
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        Error::new(
            status,
            key,
            translate(
                &self.registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(fallback),
                    ..TranslateOptions::default()
                },
            ),
        )
    }

    fn not_found(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "paymentMethod.error.notFound",
            "Payment method not found",
        )
    }

    fn provider(&self, name: &str) -> Result<Arc<dyn PaymentProvider>, Error> {
        self.registry.get_named(PAYMENTS, name).ok_or_else(|| {
            self.error(
                StatusCode::SERVICE_UNAVAILABLE,
                "config.notConfigured",
                "Payment provider is not configured",
            )
        })
    }

    fn payment_records(&self) -> Option<Arc<dyn PaymentAccountLookup>> {
        self.registry.get(PAYMENT_RECORDS).or_else(|| {
            self.registry
                .get(PAYMENT_RECORD_SERVICE)
                .map(|service| service as Arc<dyn PaymentAccountLookup>)
        })
    }
}

fn parse_method_id(raw: &str) -> Option<Uuid> {
    let trimmed = raw.strip_prefix("uuid:").unwrap_or(raw);
    Uuid::parse_str(trimmed).ok()
}

#[derive(Serialize)]
struct SetupResponse {
    #[serde(flatten)]
    intent: SetupIntent,
    provider: &'static str,
}

async fn authenticate(
    State(app): State<PaymentMethods>,
    mut request: Request,
    next: Next,
) -> Result<Response, Error> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "paymentMethod.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => app.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

async fn setup(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
) -> Result<Response, Error> {
    let provider = app.provider(PROVIDER_NAME)?;
    let intent = app
        .store
        .create_setup_intent(user.0, provider, app.payment_records())
        .await
        .map_err(|error| match error {
            SetupIntentError::NotConfigured(cfg) => Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "config.notConfigured",
                cfg.to_string(),
            ),
            SetupIntentError::Unsupported => app.error(
                StatusCode::SERVICE_UNAVAILABLE,
                "paymentMethod.error.setupIntentFailed",
                "A payment method setup provider is not configured.",
            ),
            SetupIntentError::InvalidProviderResponse => app.error(
                StatusCode::BAD_GATEWAY,
                "paymentMethod.error.setupIntentFailed",
                "The payment provider returned an invalid setup intent.",
            ),
            SetupIntentError::CustomerConflict => app.error(
                StatusCode::CONFLICT,
                "paymentMethod.error.setupIntentFailed",
                "The payment provider customer has changed.",
            ),
            SetupIntentError::Failed => app.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "paymentMethod.error.setupIntentFailed",
                "Failed to create setup intent",
            ),
        })?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(SetupResponse {
            intent,
            provider: PROVIDER_NAME,
        }),
    )
        .into_response())
}

async fn list(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
) -> Result<Json<Vec<SavedMethod>>, Error> {
    app.store.list(user.0).await.map(Json).map_err(|_| {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.listFailed",
            "Failed to list payment methods",
        )
    })
}

async fn default(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<SavedMethod>, Error> {
    let id = parse_method_id(&id).ok_or_else(|| app.not_found())?;
    let saved = app.store.set_default(user.0, id).await.map_err(|_| {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.setDefaultFailed",
            "Failed to set default payment method",
        )
    })?;
    saved.map(Json).ok_or_else(|| app.not_found())
}

async fn remove(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id = parse_method_id(&id).ok_or_else(|| app.not_found())?;
    let failure = || {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.deleteFailed",
            "Failed to delete payment method",
        )
    };
    let removed = app
        .store
        .remove(user.0, id)
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| app.not_found())?;
    if let Some(provider) = app.registry.get_named(PAYMENTS, &removed.provider) {
        if !matches!(
            provider
                .detach_payment_method(&removed.provider_payment_method_id)
                .await,
            Ok(true)
        ) {
            if let Some(logger) = app.registry.get(LOGGER) {
                logger.emit(Entry {
                    level: Level::Warn,
                    message: "Could not detach a locally removed payment method",
                    fields: &Default::default(),
                });
            }
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Computes the 5-minute deterministic SetupIntent idempotency key matching TypeScript.
pub(crate) fn setup_intent_idempotency_key(user: Uuid, now_ms: i64) -> String {
    let bucket = now_ms.div_euclid(300_000);
    sha256_hex(format!("payment-method-intent:{user}:{bucket}").as_bytes())
}

fn sha256_hex(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (input.len() as u64) * 8;
    let mut padded = input.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in chunk.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}
