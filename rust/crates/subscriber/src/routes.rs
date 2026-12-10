use std::{net::SocketAddr, num::NonZeroU32, sync::Arc};

use axum::{
    Json, Router,
    extract::{ConnectInfo, Path, RawQuery, Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    database::ErrorKind,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::JsonBody,
        validation::{coerce_number, query_values},
    },
    rate_limit::{Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource, can_manage_resource};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    SubscriberStore,
    store::{Change, Channel, Record, Status},
};

#[derive(Clone, Debug, Default)]
pub struct TrustedSubscriberClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

#[derive(Clone)]
struct App {
    store: SubscriberStore,
    registry: Arc<Registry>,
}

pub struct Subscribers {
    auth: Auth,
    app: App,
}

impl Subscribers {
    pub fn new(store: SubscriberStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            app: App { store, registry },
        }
    }

    pub fn router(&self) -> Router {
        let admin = Router::new()
            .route(
                "/subscribers",
                post(subscribe)
                    .route_layer(middleware::from_fn_with_state(
                        self.rate("subscribe"),
                        throttle,
                    ))
                    .merge(get(list)),
            )
            .route("/subscribers/{id}", get(read).delete(remove))
            .route_layer(middleware::from_fn_with_state(
                self.app.clone(),
                require_admin,
            ))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ));
        Router::new()
            .route(
                "/subscribers/confirm/{token}",
                get(confirm)
                    .head(|| async { StatusCode::METHOD_NOT_ALLOWED })
                    .route_layer(middleware::from_fn_with_state(
                        self.rate("confirm"),
                        throttle,
                    )),
            )
            .route(
                "/subscribers/unsubscribe/{token}",
                post(unsubscribe).route_layer(middleware::from_fn_with_state(
                    self.rate("unsubscribe"),
                    throttle,
                )),
            )
            .merge(admin)
            .layer(middleware::from_fn(private_response))
            .with_state(self.app.clone())
    }

    fn rate(&self, operation: &'static str) -> Throttle {
        Throttle::for_resource(Arc::clone(&self.app.registry), move |request| {
            if operation == "subscribe" {
                if let Some(ResourceUser(user)) = request.extensions().get::<ResourceUser>() {
                    return format!("resource:subscriber:{operation}:actor:{user}");
                }
            }
            let address = request
                .extensions()
                .get::<ConnectInfo<SocketAddr>>()
                .map_or_else(
                    || "unknown".to_owned(),
                    |address| address.0.ip().to_string(),
                );
            format!("resource:subscriber:{operation}:ip:{address}")
        })
    }
}

async fn private_response(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

async fn require_admin(
    State(app): State<App>,
    request: Request,
    next: Next,
) -> Result<Response, Error> {
    let user = request
        .extensions()
        .get::<ResourceUser>()
        .ok_or_else(Error::unauthorized)?
        .0;
    let claimed = request
        .extensions()
        .get::<TrustedSubscriberClaims>()
        .is_some_and(|claims| {
            claims.user == user
                && (claims.is_admin
                    || claims.role.as_deref() == Some("admin")
                    || claims.roles.iter().any(|role| role == "admin")
                    || claims
                        .permissions
                        .iter()
                        .any(|value| matches!(value.as_str(), "admin" | "subscriber:manage")))
        });
    if !claimed && !can_manage_resource(&app.registry, user, "subscriber").await {
        return Err(app.error(
            StatusCode::FORBIDDEN,
            "subscriber.error.forbidden",
            "Admin access required to manage subscribers",
        ));
    }
    Ok(next.run(request).await)
}

impl App {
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

    fn failure(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "subscriber.error.notFound",
            "Subscriber not found",
        )
    }

    fn channel(&self, raw: Option<&str>) -> Result<Channel, Error> {
        raw.and_then(Channel::parse).ok_or_else(|| {
            self.error(
                StatusCode::BAD_REQUEST,
                "subscriber.error.invalidChannel",
                "channel must be one of: email, sms, webhook",
            )
        })
    }

    fn id(&self, id: &str) -> Result<Uuid, Error> {
        id.parse().map_err(|_| self.missing())
    }
}

async fn subscribe(
    State(app): State<App>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<Response, Error> {
    let channel = app.channel(body.get("channel").and_then(Value::as_str))?;
    let address = body
        .get("address")
        .and_then(Value::as_str)
        .filter(|address| channel.valid_address(address))
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "subscriber.error.invalidAddress",
                "address is not valid for the given channel",
            )
        })?;
    let topic = body
        .get("topic")
        .and_then(Value::as_str)
        .filter(|topic| !topic.is_empty());
    let metadata = body
        .get("metadata")
        .filter(|metadata| metadata.is_object() || metadata.is_array());
    let issued = app
        .store
        .issue(channel, address, topic, metadata)
        .await
        .map_err(|error| {
            if error.kind() == ErrorKind::UniqueViolation {
                app.error(
                    StatusCode::CONFLICT,
                    "subscriber.error.alreadyExists",
                    "A subscription already exists for this channel/address/topic",
                )
            } else {
                app.failure(
                    "subscriber.error.createFailed",
                    "Failed to create subscriber",
                )
            }
        })?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "subscriber": issued.subscriber,
            "confirmToken": issued.confirm_token.expose(),
            "unsubscribeToken": issued.unsubscribe_token.expose(),
        })),
    )
        .into_response())
}

async fn confirm(State(app): State<App>, Path(token): Path<String>) -> Result<Json<Record>, Error> {
    let record = app
        .store
        .transition(&token, Change::Confirm)
        .await
        .map_err(|_| {
            app.failure(
                "subscriber.error.confirmFailed",
                "Failed to confirm subscriber",
            )
        })?
        .ok_or_else(|| {
            app.error(
                StatusCode::NOT_FOUND,
                "subscriber.error.invalidToken",
                "Invalid or expired confirmation token",
            )
        })?;
    if record.get("status").and_then(Value::as_str) == Some("unsubscribed") {
        return Err(app.error(
            StatusCode::CONFLICT,
            "subscriber.error.alreadyUnsubscribed",
            "This subscription has been unsubscribed",
        ));
    }
    Ok(Json(record))
}

async fn unsubscribe(
    State(app): State<App>,
    Path(token): Path<String>,
) -> Result<Json<Record>, Error> {
    let record = app
        .store
        .transition(&token, Change::Unsubscribe)
        .await
        .map_err(|_| {
            app.failure(
                "subscriber.error.unsubscribeFailed",
                "Failed to unsubscribe subscriber",
            )
        })?
        .ok_or_else(|| {
            app.error(
                StatusCode::NOT_FOUND,
                "subscriber.error.unsubscribeTokenInvalid",
                "Invalid or expired unsubscribe token",
            )
        })?;
    Ok(Json(record))
}

async fn list(State(app): State<App>, RawQuery(query): RawQuery) -> Result<Json<Value>, Error> {
    let query = query_values(query.as_deref().unwrap_or_default());
    let channel = query
        .get("channel")
        .map(|value| app.channel(value.as_str()))
        .transpose()?;
    let status = query
        .get("status")
        .map(|value| {
            value.as_str().and_then(Status::parse).ok_or_else(|| {
                app.error(
                    StatusCode::BAD_REQUEST,
                    "subscriber.error.invalidStatus",
                    "status must be one of: pending, confirmed, unsubscribed",
                )
            })
        })
        .transpose()?;
    let topic = query
        .get("topic")
        .map(|topic| {
            topic.as_str().ok_or_else(|| {
                app.error(
                    StatusCode::BAD_REQUEST,
                    "subscriber.error.invalidTopic",
                    "topic must be a single string",
                )
            })
        })
        .transpose()?;
    let page = positive(query.get("page"), 1, u32::MAX);
    let limit = positive(query.get("limit"), 20, 100);
    let offset = (page - 1).saturating_mul(limit);
    let (records, total) = app
        .store
        .list(
            channel,
            status,
            topic,
            Page {
                offset,
                limit: NonZeroU32::new(limit).expect("nonzero query limit"),
            },
        )
        .await
        .map_err(|_| app.failure("subscriber.error.listFailed", "Failed to list subscribers"))?;
    Ok(Json(
        json!({"data":records,"total":total,"page":page,"limit":limit}),
    ))
}

fn positive(raw: Option<&Value>, default: u32, maximum: u32) -> u32 {
    raw.map(coerce_number)
        .filter(|value| !value.is_nan() && *value != 0.0)
        .map(|value| value.clamp(1.0, f64::from(maximum)))
        .filter(|value| value.fract() == 0.0)
        .map_or(default, |value| value as u32)
}

async fn read(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Record>, Error> {
    let record = app
        .store
        .read(app.id(&id)?)
        .await
        .map_err(|_| app.failure("subscriber.error.readFailed", "Failed to read subscriber"))?
        .ok_or_else(|| app.missing())?;
    Ok(Json(record))
}

async fn remove(State(app): State<App>, Path(id): Path<String>) -> Result<StatusCode, Error> {
    if !app.store.delete(app.id(&id)?).await.map_err(|_| {
        app.failure(
            "subscriber.error.deleteFailed",
            "Failed to delete subscriber",
        )
    })? {
        return Err(app.missing());
    }
    Ok(StatusCode::NO_CONTENT)
}
