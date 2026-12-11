//! Same-origin redirects shared by hosted checkout and customer portals.

use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use url::Url;

/// Default application route for verifying a completed hosted checkout.
pub const DEFAULT_PLAN_UPDATED_PATH: &str = "/plan-updated";

const QUERY_VALUE: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

/// Hosted checkout return addresses. The success URL can contain a literal provider placeholder.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CheckoutRedirects {
    pub success_url: String,
    pub cancel_url: String,
}

/// Checkout return addresses together with the resolved application origin metadata.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedCheckoutRedirects {
    pub success_url: String,
    pub cancel_url: String,
    pub app_origin: String,
    pub using_fallback_origin: bool,
}

/// A validated HTTP application origin without credentials or a route.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AppOrigin {
    origin: String,
    pub using_fallback_origin: bool,
}

/// Invalid application origin or checkout route configuration.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidRedirect;

impl std::fmt::Display for InvalidRedirect {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("invalid payment redirect configuration")
    }
}

impl std::error::Error for InvalidRedirect {}

impl AppOrigin {
    /// Validate a configured application origin.
    pub fn new(origin: &str) -> Result<Self, InvalidRedirect> {
        let origin = Url::parse(origin.trim_end_matches('/')).map_err(|_| InvalidRedirect)?;
        if !matches!(origin.scheme(), "http" | "https")
            || origin.host().is_none()
            || origin.path() != "/"
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.query().is_some()
            || origin.fragment().is_some()
        {
            return Err(InvalidRedirect);
        }
        Ok(Self {
            origin: origin.origin().ascii_serialization(),
            using_fallback_origin: false,
        })
    }

    /// Use the configured application origin or the conventional local frontend port.
    pub fn from_environment() -> Result<Self, InvalidRedirect> {
        let application = std::env::var("APP_ORIGIN").ok();
        let origin = std::env::var("ORIGIN").ok();
        let port = std::env::var("PORT")
            .ok()
            .and_then(|port| port.parse().ok());
        Self::resolve(application.as_deref(), origin.as_deref(), port)
    }

    /// Resolve explicit configuration sources in their normal precedence order.
    pub fn resolve(
        application: Option<&str>,
        origin: Option<&str>,
        api_port: Option<u16>,
    ) -> Result<Self, InvalidRedirect> {
        if let Some(value) = [application, origin]
            .into_iter()
            .flatten()
            .find(|value| !value.is_empty())
        {
            return Self::new(value);
        }
        let port = api_port
            .filter(|port| *port > 0)
            .unwrap_or(4000)
            .checked_sub(1000)
            .filter(|port| *port > 0)
            .ok_or(InvalidRedirect)?;
        let mut fallback = Self::new(&format!("http://localhost:{port}"))?;
        fallback.using_fallback_origin = true;
        Ok(fallback)
    }

    /// Return the normalized HTTP origin (`scheme://host[:port]`).
    pub fn as_str(&self) -> &str {
        &self.origin
    }

    /// Build hosted checkout redirects with origin metadata using configured or environment paths.
    pub fn resolve_checkout_urls(
        &self,
        provider: &str,
        session_id_token: Option<&str>,
        updated_path: Option<&str>,
        cancel_path: Option<&str>,
    ) -> Result<ResolvedCheckoutRedirects, InvalidRedirect> {
        let redirects =
            self.checkout_urls(provider, session_id_token, updated_path, cancel_path)?;
        Ok(ResolvedCheckoutRedirects {
            success_url: redirects.success_url,
            cancel_url: redirects.cancel_url,
            app_origin: self.origin.clone(),
            using_fallback_origin: self.using_fallback_origin,
        })
    }

    /// Build hosted checkout redirects reading `PAYMENTS_PLAN_UPDATED_PATH` and
    /// `PAYMENTS_CHECKOUT_CANCEL_PATH` from the environment when not overridden.
    pub fn checkout_urls_from_env(
        &self,
        provider: &str,
        session_id_token: Option<&str>,
    ) -> Result<ResolvedCheckoutRedirects, InvalidRedirect> {
        let updated = std::env::var("PAYMENTS_PLAN_UPDATED_PATH").ok();
        let cancel = std::env::var("PAYMENTS_CHECKOUT_CANCEL_PATH").ok();
        self.resolve_checkout_urls(
            provider,
            session_id_token,
            updated.as_deref(),
            cancel.as_deref(),
        )
    }

    /// Build a billing portal return URL reading `PAYMENTS_BILLING_RETURN_PATH` as fallback.
    pub fn portal_url_from_env(
        &self,
        requested_path: Option<&str>,
        legacy_url: Option<&str>,
    ) -> Result<String, InvalidRedirect> {
        let configured = std::env::var("PAYMENTS_BILLING_RETURN_PATH").ok();
        self.portal_url(requested_path, legacy_url, configured.as_deref())
    }

    /// Build hosted checkout redirects from application-relative configured paths.
    pub fn checkout_urls(
        &self,
        provider: &str,
        session_id_token: Option<&str>,
        updated_path: Option<&str>,
        cancel_path: Option<&str>,
    ) -> Result<CheckoutRedirects, InvalidRedirect> {
        let updated_path = updated_path
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_PLAN_UPDATED_PATH);
        let success = self.configured_path(updated_path)?;
        let (before_fragment, fragment) = success
            .split_once('#')
            .map_or((success.as_str(), None), |(path, fragment)| {
                (path, Some(fragment))
            });
        let separator = if before_fragment.contains('?') {
            '&'
        } else {
            '?'
        };
        let provider = utf8_percent_encode(provider, QUERY_VALUE);
        let mut success_url = format!("{before_fragment}{separator}provider={provider}");
        if let Some(token) = session_id_token.filter(|value| !value.is_empty()) {
            if !token.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'{' | b'}' | b'_' | b'-')
            }) {
                return Err(InvalidRedirect);
            }
            success_url.push_str("&sessionId=");
            success_url.push_str(token);
        }
        if let Some(fragment) = fragment {
            success_url.push('#');
            success_url.push_str(fragment);
        }
        Ok(CheckoutRedirects {
            success_url,
            cancel_url: self.configured_path(cancel_path.unwrap_or_default())?,
        })
    }

    /// Build a portal return URL from the caller's path or legacy same-origin URL.
    /// A malformed caller destination falls back to the configured path or app root.
    pub fn portal_url(
        &self,
        requested_path: Option<&str>,
        legacy_url: Option<&str>,
        configured_path: Option<&str>,
    ) -> Result<String, InvalidRedirect> {
        let path =
            requested_path.or_else(|| legacy_url.and_then(|url| url.strip_prefix(&self.origin)));
        match path.filter(|path| safe_path(path)) {
            Some(path) => Ok(format!("{}{path}", self.origin)),
            None => self.configured_path(configured_path.unwrap_or_default()),
        }
    }

    fn configured_path(&self, path: &str) -> Result<String, InvalidRedirect> {
        if path.is_empty() {
            return Ok(self.origin.clone());
        }
        let path = if path.starts_with('/') {
            path.to_owned()
        } else {
            format!("/{path}")
        };
        if !safe_path(&path) {
            return Err(InvalidRedirect);
        }
        Ok(format!("{}{path}", self.origin))
    }
}

/// Resolve checkout redirect URLs from the process environment (`APP_ORIGIN`, `ORIGIN`, `PORT`,
/// `PAYMENTS_PLAN_UPDATED_PATH`, `PAYMENTS_CHECKOUT_CANCEL_PATH`).
pub fn resolve_checkout_redirect_urls(
    provider: &str,
    session_id_token: Option<&str>,
) -> Result<ResolvedCheckoutRedirects, InvalidRedirect> {
    AppOrigin::from_environment()?.checkout_urls_from_env(provider, session_id_token)
}

/// Resolve a billing portal return URL from the process environment (`APP_ORIGIN`, `ORIGIN`,
/// `PORT`, `PAYMENTS_BILLING_RETURN_PATH`).
pub fn resolve_billing_portal_return_url(
    requested_path: Option<&str>,
    legacy_url: Option<&str>,
) -> Result<String, InvalidRedirect> {
    AppOrigin::from_environment()?.portal_url_from_env(requested_path, legacy_url)
}

fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && !path.bytes().any(|byte| byte.is_ascii_control())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkout_redirects_use_the_app_origin_and_keep_the_provider_placeholder() {
        let origin = AppOrigin::resolve(
            Some("https://app.example///"),
            Some("https://ignored.example"),
            Some(4030),
        )
        .unwrap();
        assert!(!origin.using_fallback_origin);
        let redirects = origin
            .checkout_urls(
                "stripe beta",
                Some("{CHECKOUT_SESSION_ID}"),
                Some("billing/success?from=account#top"),
                None,
            )
            .unwrap();
        assert_eq!(
            redirects.success_url,
            "https://app.example/billing/success?from=account&provider=stripe%20beta&sessionId={CHECKOUT_SESSION_ID}#top"
        );
        assert_eq!(redirects.cancel_url, "https://app.example");
        let fallback = AppOrigin::resolve(None, None, Some(4030)).unwrap();
        assert!(fallback.using_fallback_origin);
        assert_eq!(
            fallback
                .checkout_urls("paypal", None, None, Some("billing"))
                .unwrap()
                .success_url,
            "http://localhost:3030/plan-updated?provider=paypal"
        );
        assert!(
            origin
                .checkout_urls("stripe", None, Some("//elsewhere.example"), None)
                .is_err()
        );
        assert!(AppOrigin::new("https://rust-user@merchant.example").is_err());
    }

    #[test]
    fn portal_redirects_only_accept_same_origin_absolute_paths() {
        let origin = AppOrigin::new("https://app.example").unwrap();
        for path in [
            "https://elsewhere.example",
            "//elsewhere.example",
            "/\\elsewhere.example",
            "/\n/elsewhere.example",
        ] {
            assert_eq!(
                origin
                    .portal_url(Some(path), None, Some("billing"))
                    .unwrap(),
                "https://app.example/billing"
            );
        }
        assert_eq!(
            origin
                .portal_url(None, Some("https://app.example/billing?from=portal"), None)
                .unwrap(),
            "https://app.example/billing?from=portal"
        );
        assert_eq!(
            origin
                .portal_url(None, Some("https://app.example.evil/billing"), None)
                .unwrap(),
            "https://app.example"
        );
        assert_eq!(
            origin
                .portal_url(Some("/account"), Some("https://app.example/billing"), None)
                .unwrap(),
            "https://app.example/account"
        );
    }
}
