//! Default Stripe-backed billing router and plan-catalogue registration matching
//! `@molecule/api-bonds-default-express`.

use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
    sync::Arc,
};

use axum::{
    Router,
    body::Bytes,
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    logger::{Entry, Level, Log},
    payments::{Capabilities, PAYMENTS, PLANS, Plan, PlanAlias, PlanPeriod, SubscriptionChange},
};
use molecule_api_auth::Auth;
use molecule_api_payment_resource::Plans;

/// One price option under a pricing tier.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PricingPrice {
    pub stripe_price_id: Option<String>,
    pub period: Option<String>,
    pub price: Option<String>,
}

/// One public pricing tier exposed by `GET /tiers` and registered into `PLANS`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PricingTier {
    pub key: String,
    pub name: Option<String>,
    pub prices: Vec<PricingPrice>,
}

/// Resolved entitlement tier snapshot returned by `GET /status`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EffectiveTier {
    pub plan_key: String,
    pub category: String,
    pub name: String,
    /// Pre-serialized JSON value for tier limits (e.g. `{"seats":5}` or `{}`).
    pub limits_json: String,
}

/// Async callback resolving the authenticated user's effective tier for `GET /status`.
pub type TierResolver =
    Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = EffectiveTier> + Send>> + Send + Sync>;

/// Options for [`billing_router`].
#[derive(Clone)]
pub struct BillingOptions {
    pub get_pricing_tiers: Arc<dyn Fn() -> Vec<PricingTier> + Send + Sync>,
    pub plan_keys: BTreeMap<String, String>,
    pub free_plan_key: String,
    pub resolve_tier: TierResolver,
}

/// Derive the Stripe plan catalogue from `tiers` and register it into the bonded `PLANS` service.
///
/// Follows the fleet convention `${tier.key}Monthly` / `${tier.key}Yearly` -> `plan_keys`. Paid
/// prices whose `plan_keys` entry is absent are skipped with a warning log. Returns the number of
/// plans registered.
pub fn register_plans_from_tiers(
    bonds: &Arc<Registry>,
    tiers: &[PricingTier],
    plan_keys: &BTreeMap<String, String>,
) -> usize {
    let mut derived = Vec::new();
    for tier in tiers {
        for price in &tier.prices {
            let Some(stripe_price_id) =
                price.stripe_price_id.as_deref().filter(|id| !id.is_empty())
            else {
                continue;
            };
            let yearly = price.period.as_deref() == Some("year");
            let suffix = if yearly { "Yearly" } else { "Monthly" };
            let plan_keys_key = format!("{}{suffix}", tier.key);
            let Some(plan_key) = plan_keys.get(&plan_keys_key).filter(|k| !k.is_empty()) else {
                let period_label = if yearly { "year" } else { "month" };
                let message = format!(
                    "billing: no planKeys entry \"{plan_keys_key}\" for tier \"{}\" ({period_label}) — its Stripe price {stripe_price_id} cannot grant a plan",
                    tier.key
                );
                Log::from_env(Arc::clone(bonds)).emit(Entry {
                    level: Level::Warn,
                    message: &message,
                    fields: &Default::default(),
                });
                continue;
            };
            let title = tier.name.clone().unwrap_or_else(|| tier.key.clone());
            derived.push(Plan {
                plan_key: plan_key.clone(),
                platform_key: "stripe".to_owned(),
                platform_product_id: String::new(),
                platform_price_ids: vec![stripe_price_id.to_owned()],
                alias: if yearly {
                    PlanAlias::Yearly
                } else {
                    PlanAlias::Monthly
                },
                period: if yearly {
                    PlanPeriod::Year
                } else {
                    PlanPeriod::Month
                },
                price: price.price.clone().unwrap_or_default(),
                auto_renews: Some(true),
                title: title.clone(),
                title_key: Some(String::new()),
                description: title,
                description_key: Some(String::new()),
                capabilities: Capabilities { premium: true },
                ..Plan::default()
            });
        }
    }
    let count = derived.len();
    if count > 0 {
        let plans = bonds.get_or_bond(PLANS, Arc::new(Plans::from_env()));
        plans.register(derived);
    }
    count
}

#[derive(Clone)]
struct BillingState {
    auth: Auth,
    bonds: Arc<Registry>,
    options: BillingOptions,
}

/// Build the default billing router exposing `POST /checkout`, `POST /cancel`, `GET /status`, and
/// `GET /tiers`.
pub fn billing_router(auth: Auth, bonds: Arc<Registry>, options: BillingOptions) -> Router {
    let initial_tiers = (options.get_pricing_tiers)();
    register_plans_from_tiers(&bonds, &initial_tiers, &options.plan_keys);
    let state = BillingState {
        auth,
        bonds,
        options,
    };
    Router::new()
        .route("/checkout", post(checkout))
        .route("/cancel", post(cancel))
        .route("/status", get(status))
        .route("/tiers", get(tiers))
        .with_state(state)
}

async fn checkout(State(state): State<BillingState>, request: Request) -> Response {
    let current_tiers = (state.options.get_pricing_tiers)();
    register_plans_from_tiers(&state.bonds, &current_tiers, &state.options.plan_keys);

    let (parts, body) = request.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024).await else {
        return json_error(
            StatusCode::BAD_REQUEST,
            &translate_default(&state.bonds, "validation.failed", "Validation failed"),
        );
    };
    let Some(price_id) = extract_non_empty_string_field(&bytes, "priceId") else {
        return json_error(
            StatusCode::BAD_REQUEST,
            &translate_default(&state.bonds, "validation.failed", "Validation failed"),
        );
    };
    let Ok(session) = state
        .auth
        .verify_session(&parts.headers, &parts.method)
        .await
    else {
        return json_error(
            StatusCode::UNAUTHORIZED,
            &translate_default(&state.bonds, "auth.unauthorized", "Unauthorized"),
        );
    };

    let valid_ids: BTreeSet<&str> = current_tiers
        .iter()
        .flat_map(|tier| tier.prices.iter())
        .filter_map(|price| price.stripe_price_id.as_deref())
        .filter(|id| !id.is_empty())
        .collect();
    if !valid_ids.contains(price_id.as_str()) {
        let fallback = format!("Unknown priceId \"{price_id}\".");
        let msg = translate(
            &state.bonds,
            "billing.error.unknownPriceId",
            None,
            TranslateOptions {
                default_value: Some(&fallback),
                ..TranslateOptions::default()
            },
        );
        return json_error(StatusCode::BAD_REQUEST, &msg);
    }

    let Some(provider) = state.bonds.get_named(PAYMENTS, "stripe") else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            &translate_default(
                &state.bonds,
                "billing.error.providerUnavailable",
                "Billing provider unavailable. Try again later.",
            ),
        );
    };
    let Some(checkout_ops) = provider.billing().checkout else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            &translate_default(
                &state.bonds,
                "billing.error.providerUnavailable",
                "Billing provider unavailable. Try again later.",
            ),
        );
    };
    match checkout_ops.checkout(session.user_id, &price_id).await {
        Ok(SubscriptionChange::Checkout { url }) if !url.is_empty() => json_response(
            StatusCode::OK,
            format!(r#"{{"checkoutUrl":{}}}"#, json_str(&url)),
        ),
        Ok(SubscriptionChange::Updated { subscription }) => {
            let sub_json = match subscription {
                Some(sub) => {
                    let mut fields = Vec::new();
                    if let Some(exp) = sub.expires_at {
                        fields.push(format!(r#""expiresAt":{}"#, json_str(&exp)));
                    }
                    if let Some(renews) = sub.auto_renews {
                        fields.push(format!(r#""autoRenews":{renews}"#));
                    }
                    format!("{{{}}}", fields.join(","))
                }
                None => "null".to_owned(),
            };
            json_response(
                StatusCode::OK,
                format!(r#"{{"updated":true,"subscription":{sub_json}}}"#),
            )
        }
        Ok(SubscriptionChange::Checkout { .. } | SubscriptionChange::Unchanged) | Err(_) => {
            json_error(
                StatusCode::BAD_GATEWAY,
                &translate_default(
                    &state.bonds,
                    "billing.error.checkoutFailed",
                    "Could not start checkout. Try again later.",
                ),
            )
        }
    }
}

async fn cancel(State(state): State<BillingState>, request: Request) -> Response {
    let Ok(session) = state
        .auth
        .verify_session(request.headers(), request.method())
        .await
    else {
        return json_error(
            StatusCode::UNAUTHORIZED,
            &translate_default(&state.bonds, "auth.unauthorized", "Unauthorized"),
        );
    };
    let Some(provider) = state.bonds.get_named(PAYMENTS, "stripe") else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            &translate_default(
                &state.bonds,
                "billing.error.providerUnavailable",
                "Billing provider unavailable. Try again later.",
            ),
        );
    };
    let Some(cancellation) = provider.billing().cancellation else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            &translate_default(
                &state.bonds,
                "billing.error.providerUnavailable",
                "Billing provider unavailable. Try again later.",
            ),
        );
    };
    match cancellation.cancel(session.user_id).await {
        Ok(true) => json_response(StatusCode::OK, r#"{"canceled":true}"#.to_owned()),
        Ok(false) => json_error(
            StatusCode::BAD_REQUEST,
            &translate_default(
                &state.bonds,
                "billing.error.cancelFailed",
                "No active subscription to cancel.",
            ),
        ),
        Err(_) => json_error(
            StatusCode::BAD_GATEWAY,
            &translate_default(
                &state.bonds,
                "billing.error.cancelFailed",
                "No active subscription to cancel.",
            ),
        ),
    }
}

async fn status(State(state): State<BillingState>, request: Request) -> Response {
    let Ok(session) = state
        .auth
        .verify_session(request.headers(), request.method())
        .await
    else {
        return json_error(
            StatusCode::UNAUTHORIZED,
            &translate_default(&state.bonds, "auth.unauthorized", "Unauthorized"),
        );
    };
    let tier = (state.options.resolve_tier)(session.user_id.to_string()).await;
    let is_free = tier.plan_key == state.options.free_plan_key;
    let limits = if tier.limits_json.trim().is_empty() {
        "{}"
    } else {
        tier.limits_json.trim()
    };
    json_response(
        StatusCode::OK,
        format!(
            r#"{{"planKey":{},"category":{},"name":{},"limits":{limits},"isFree":{is_free}}}"#,
            json_str(&tier.plan_key),
            json_str(&tier.category),
            json_str(&tier.name),
        ),
    )
}

async fn tiers(State(state): State<BillingState>) -> Response {
    let list = (state.options.get_pricing_tiers)();
    let encoded: Vec<String> = list.iter().map(encode_tier).collect();
    json_response(
        StatusCode::OK,
        format!(r#"{{"data":[{}]}}"#, encoded.join(",")),
    )
}

fn encode_tier(tier: &PricingTier) -> String {
    let mut parts = vec![format!(r#""key":{}"#, json_str(&tier.key))];
    if let Some(name) = &tier.name {
        parts.push(format!(r#""name":{}"#, json_str(name)));
    }
    let prices: Vec<String> = tier
        .prices
        .iter()
        .map(|price| {
            let mut p = Vec::new();
            match &price.stripe_price_id {
                Some(id) => p.push(format!(r#""stripePriceId":{}"#, json_str(id))),
                None => p.push(r#""stripePriceId":null"#.to_owned()),
            }
            if let Some(period) = &price.period {
                p.push(format!(r#""period":{}"#, json_str(period)));
            }
            if let Some(amount) = &price.price {
                p.push(format!(r#""price":{}"#, json_str(amount)));
            }
            format!("{{{}}}", p.join(","))
        })
        .collect();
    parts.push(format!(r#""prices":[{}]"#, prices.join(",")));
    format!("{{{}}}", parts.join(","))
}

pub(crate) fn translate_default(bonds: &Registry, key: &str, default_value: &str) -> String {
    translate(
        bonds,
        key,
        None,
        TranslateOptions {
            default_value: Some(default_value),
            ..TranslateOptions::default()
        },
    )
}

pub(crate) fn json_error(status: StatusCode, message: &str) -> Response {
    json_response(status, format!(r#"{{"error":{}}}"#, json_str(message)))
}

pub(crate) fn json_response(status: StatusCode, body: String) -> Response {
    (
        status,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        )],
        body,
    )
        .into_response()
}

pub(crate) fn json_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str(r#"\""#),
            '\\' => out.push_str(r#"\\"#),
            '\n' => out.push_str(r#"\n"#),
            '\r' => out.push_str(r#"\r"#),
            '\t' => out.push_str(r#"\t"#),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Extract a required non-empty JSON string property from a top-level JSON object.
fn extract_non_empty_string_field(bytes: &Bytes, target_key: &str) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?.trim();
    let inner = text.strip_prefix('{')?.strip_suffix('}')?;
    let mut chars = inner.chars().peekable();
    loop {
        skip_ws(&mut chars);
        chars.peek()?;
        let key = parse_json_string(&mut chars)?;
        skip_ws(&mut chars);
        if chars.next() != Some(':') {
            return None;
        }
        skip_ws(&mut chars);
        if key == target_key {
            let value = parse_json_string(&mut chars)?;
            return (!value.is_empty()).then_some(value);
        }
        skip_json_value(&mut chars)?;
        skip_ws(&mut chars);
        match chars.next() {
            Some(',') => continue,
            None => return None,
            _ => return None,
        }
    }
}

fn skip_ws(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while chars.peek().is_some_and(|c| c.is_ascii_whitespace()) {
        chars.next();
    }
}

fn parse_json_string(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<String> {
    if chars.next() != Some('"') {
        return None;
    }
    let mut out = String::new();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                '/' => out.push('/'),
                'b' => out.push('\u{0008}'),
                'f' => out.push('\u{000c}'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                'u' => {
                    let mut hex = String::with_capacity(4);
                    for _ in 0..4 {
                        hex.push(chars.next()?);
                    }
                    let code = u32::from_str_radix(&hex, 16).ok()?;
                    out.push(char::from_u32(code)?);
                }
                _ => return None,
            },
            c if (c as u32) < 0x20 => return None,
            c => out.push(c),
        }
    }
    None
}

fn skip_json_value(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Option<()> {
    skip_ws(chars);
    match *chars.peek()? {
        '"' => {
            parse_json_string(chars)?;
            Some(())
        }
        '{' | '[' => {
            let open = chars.next()?;
            let close = if open == '{' { '}' } else { ']' };
            let mut depth = 1usize;
            while let Some(ch) = chars.next() {
                if ch == '"' {
                    while let Some(inner) = chars.next() {
                        if inner == '\\' {
                            chars.next()?;
                        } else if inner == '"' {
                            break;
                        }
                    }
                } else if ch == open {
                    depth += 1;
                } else if ch == close {
                    depth -= 1;
                    if depth == 0 {
                        return Some(());
                    }
                }
            }
            None
        }
        _ => {
            let mut consumed = false;
            while let Some(&ch) = chars.peek() {
                if matches!(ch, ',' | '}' | ']') || ch.is_ascii_whitespace() {
                    break;
                }
                consumed = true;
                chars.next();
            }
            consumed.then_some(())
        }
    }
}
