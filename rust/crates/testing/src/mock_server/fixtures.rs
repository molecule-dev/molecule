use std::collections::BTreeMap;

use axum::http::{Method, StatusCode};
use percent_encoding::percent_decode_str;
use regex_lite::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{ResponseState, Scenario};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Endpoint {
    pub method: String,
    pub path: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fixture {
    pub endpoint: Endpoint,
    pub success_response: Value,
    pub empty_response: Value,
    pub error_response: Value,
}

/// The ordered interchange format produced by the TypeScript fixture builder.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureSet {
    pub app_type: String,
    pub endpoints: Vec<(String, Fixture)>,
}

#[derive(Debug)]
pub struct InvalidRoute;

impl std::fmt::Display for InvalidRoute {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("invalid mock HTTP route")
    }
}

impl std::error::Error for InvalidRoute {}

pub struct Routes(Vec<Route>);

struct Route {
    key: String,
    method: Method,
    path: String,
    params: Vec<String>,
    matcher: Regex,
    fixture: Fixture,
}

pub struct MatchedRoute<'a> {
    pub key: &'a str,
    pub method: &'a Method,
    pub path: &'a str,
    pub params: BTreeMap<&'a str, String>,
    fixture: &'a Fixture,
}

impl Routes {
    pub fn new(endpoints: Vec<(String, Fixture)>) -> Result<Self, InvalidRoute> {
        let mut routes: Vec<_> = endpoints
            .into_iter()
            .map(|(key, fixture)| {
                let path = &fixture.endpoint.path;
                if !path.starts_with('/') || path.len() > 4096 {
                    return Err(InvalidRoute);
                }
                let path = if path.starts_with("/api") {
                    path.clone()
                } else {
                    format!("/api{path}")
                };
                let method =
                    Method::try_from(fixture.endpoint.method.to_ascii_uppercase().as_bytes())
                        .map_err(|_| InvalidRoute)?;
                let (matcher, params) = compile(&path)?;
                Ok(Route {
                    key,
                    method,
                    path,
                    params,
                    matcher,
                    fixture,
                })
            })
            .collect::<Result<_, _>>()?;
        routes.sort_by_key(|route| {
            route
                .path
                .split('/')
                .filter(|segment| segment.starts_with(':'))
                .count()
        });
        Ok(Self(routes))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn find<'a>(&'a self, method: &str, path: &str) -> Option<MatchedRoute<'a>> {
        self.0.iter().find_map(|route| {
            if !method.eq_ignore_ascii_case(route.method.as_str()) {
                return None;
            }
            let captures = route.matcher.captures(path)?;
            let params = route
                .params
                .iter()
                .enumerate()
                .filter_map(|(index, name)| {
                    let raw = captures.get(index + 1)?.as_str();
                    let decoded = percent_decode_str(raw)
                        .decode_utf8()
                        .map_or_else(|_| raw.to_owned(), |value| value.into_owned());
                    Some((name.as_str(), decoded))
                })
                .collect();
            Some(MatchedRoute {
                key: &route.key,
                method: &route.method,
                path: &route.path,
                params,
                fixture: &route.fixture,
            })
        })
    }
}

impl MatchedRoute<'_> {
    pub fn serve(&self, state: ResponseState) -> (StatusCode, Value) {
        let (status, body) = match state.state {
            Scenario::Success if self.method == Method::DELETE => {
                (StatusCode::NO_CONTENT, Value::Null)
            }
            Scenario::Success if self.method == Method::POST => {
                (StatusCode::CREATED, self.fixture.success_response.clone())
            }
            Scenario::Success => (StatusCode::OK, self.fixture.success_response.clone()),
            Scenario::Empty => (StatusCode::OK, self.fixture.empty_response.clone()),
            Scenario::Error => (
                StatusCode::INTERNAL_SERVER_ERROR,
                self.fixture.error_response.clone(),
            ),
            Scenario::Unauthorized => (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"})),
        };
        let status = state
            .status
            .filter(|status| (200..600).contains(&status.as_u16()))
            .unwrap_or(status);
        (
            status,
            if status == StatusCode::NO_CONTENT {
                Value::Null
            } else {
                body
            },
        )
    }
}

fn compile(path: &str) -> Result<(Regex, Vec<String>), InvalidRoute> {
    let mut params = Vec::new();
    let mut pattern = String::from("^");
    let mut segments = path.trim_end_matches('/').chars().peekable();
    while let Some(character) = segments.next() {
        match character {
            ':' | '*'
                if segments.peek().copied().is_some_and(|next| {
                    next.is_ascii_alphabetic() || matches!(next, '_' | '$')
                }) =>
            {
                let mut parameter = String::new();
                while let Some(next) = segments
                    .peek()
                    .copied()
                    .filter(|next| next.is_ascii_alphanumeric() || matches!(next, '_' | '$'))
                {
                    parameter.push(next);
                    segments.next();
                }
                params.push(parameter);
                pattern.push_str(if character == ':' {
                    "([^/]+?)"
                } else {
                    "(.+?)"
                });
            }
            '{' => pattern.push_str("(?:"),
            '}' => pattern.push_str(")?"),
            _ => {
                if ".*+?^$|()[]\\".contains(character) {
                    pattern.push('\\');
                }
                pattern.push(character);
            }
        }
    }
    pattern.push_str("/?$");
    let matcher = RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .build()
        .map_err(|_| InvalidRoute)?;
    Ok((matcher, params))
}
