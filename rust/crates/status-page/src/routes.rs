use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
};
use chrono::{SecondsFormat, Utc};
use molecule_api::{
    analytics::{ANALYTICS, Event},
    bond::Registry,
    data_store::Page,
    i18n::{Interpolation, TranslateOptions, Values, translate},
    middleware::{
        body::JsonBody,
        validation::{Schema, SerdeSchema},
    },
    resource::Error,
};
use molecule_api_auth::{
    Auth, ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    IncidentInput, IncidentPatch, ServiceInput, ServicePatch, StatusStore, types::valid_url,
};

pub const STATUS_RESOURCE: &str = "status";
pub const STATUS_ACTION: &str = "manage";
pub const MANAGE_STATUS: &str = "status:manage";

/// Claims from a server-side identity provider. The user must match the authenticated session.
#[derive(Clone, Debug, Default)]
pub struct TrustedStatusClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

pub struct StatusPage {
    auth: Auth,
    state: App,
}

#[derive(Clone)]
struct App {
    store: StatusStore,
    registry: Arc<Registry>,
}

impl StatusPage {
    pub fn new(store: StatusStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            state: App { store, registry },
        }
    }

    pub fn router(&self) -> Router {
        let writes = Router::new()
            .route("/status/services", post(create_service))
            .route(
                "/status/services/{id}",
                patch(update_service).delete(delete_service),
            )
            .route("/status/incidents", post(create_incident))
            .route("/status/incidents/{id}", patch(update_incident))
            .route_layer(middleware::from_fn_with_state(
                self.state.clone(),
                require_admin,
            ))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ));
        Router::new()
            .route("/status", get(get_status))
            .route("/status/services", get(list_services))
            .route("/status/services/{id}", get(get_service))
            .route("/status/incidents", get(list_incidents))
            .route("/status/uptime", get(get_uptime))
            .merge(writes)
            .with_state(self.state.clone())
    }
}

impl App {
    fn error(
        &self,
        status: StatusCode,
        key: &'static str,
        fallback: &'static str,
        values: Option<&Values>,
    ) -> Error {
        let message = translate(
            &self.registry,
            key,
            values,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        );
        Error::new(status, key, message)
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback, None)
    }

    fn not_found(&self, incident: bool) -> Error {
        let (key, message) = if incident {
            ("status.error.incidentNotFound", "Incident not found.")
        } else {
            ("status.error.serviceNotFound", "Service not found.")
        };
        self.error(StatusCode::NOT_FOUND, key, message, None)
    }

    fn forbidden(&self) -> Error {
        self.error(
            StatusCode::FORBIDDEN,
            "status.error.forbidden",
            "Permission required to manage the status page",
            None,
        )
    }

    fn validation(&self, detail: String) -> Error {
        let values = Values::from([("errors".to_owned(), Interpolation::Text(detail))]);
        self.error(
            StatusCode::BAD_REQUEST,
            "status.error.validationFailed",
            "Validation failed: {{errors}}",
            Some(&values),
        )
    }

    fn input<T: DeserializeOwned>(&self, value: Value, optional: &[&str]) -> Result<T, Error> {
        if let Some(field) = optional
            .iter()
            .find(|field| value.get(**field).is_some_and(Value::is_null))
        {
            return Err(self.validation(format!("{field}: Null is not allowed")));
        }
        SerdeSchema::<T>::parse(value).map_err(|issues| {
            let detail = issues
                .into_iter()
                .map(|issue| format!("{}: {}", issue.field, issue.message))
                .collect::<Vec<_>>()
                .join(", ");
            self.validation(detail)
        })
    }

    async fn admin(
        &self,
        user: Option<&ResourceUser>,
        claims: Option<&TrustedStatusClaims>,
        signed: Option<&VerifiedResourceClaims>,
    ) -> bool {
        let Some(ResourceUser(user)) = user else {
            return false;
        };
        if claims.is_some_and(|claims| {
            claims.user == *user
                && (claims.is_admin
                    || claims.role.as_deref() == Some("admin")
                    || claims.roles.iter().any(|role| role == "admin")
                    || claims
                        .permissions
                        .iter()
                        .any(|permission| matches!(permission.as_str(), "admin" | MANAGE_STATUS)))
        }) || signed.is_some_and(|claims| signed_status_admin(claims, *user))
        {
            return true;
        }
        can_manage_resource(&self.registry, *user, STATUS_RESOURCE).await
    }

    fn track(&self, name: &str, properties: Map<String, Value>) {
        if let Some(provider) = self.registry.get(ANALYTICS) {
            let event = Event {
                name: name.to_owned(),
                properties: Some(properties),
                ..Event::default()
            };
            tokio::spawn(async move {
                let _ = provider.track(event).await;
            });
        }
    }
}

fn signed_status_admin(claims: &VerifiedResourceClaims, user: Uuid) -> bool {
    let included = |key, permitted: &[&str]| {
        claims
            .get(user, key)
            .and_then(Value::as_array)
            .is_some_and(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|value| permitted.contains(&value))
            })
    };
    claims.get(user, "isAdmin").and_then(Value::as_bool) == Some(true)
        || claims.get(user, "role").and_then(Value::as_str) == Some("admin")
        || included("roles", &["admin"])
        || included("permissions", &["admin", MANAGE_STATUS])
}

async fn require_admin(
    State(state): State<App>,
    request: Request,
    next: Next,
) -> Result<Response, Error> {
    let user = request.extensions().get::<ResourceUser>();
    if user.is_none() {
        return Err(Error::unauthorized());
    }
    if !state
        .admin(
            user,
            request.extensions().get::<TrustedStatusClaims>(),
            request.extensions().get::<VerifiedResourceClaims>(),
        )
        .await
    {
        return Err(state.forbidden());
    }
    Ok(next.run(request).await)
}

async fn get_status(State(state): State<App>) -> Result<Json<Value>, Error> {
    let rows = state.store.services(true).await.map_err(|_| {
        state.failed(
            "status.error.getStatusFailed",
            "Failed to fetch system status.",
        )
    })?;
    let mut overall = "operational";
    let mut services = Vec::with_capacity(rows.len());
    for row in rows {
        let status = row["latestCheck"]["status"].as_str().unwrap_or("unknown");
        if status == "down" {
            overall = "down";
        } else if status == "degraded" && overall == "operational" {
            overall = "degraded";
        }
        services.push(json!({"id":row["id"],"name":row["name"],"status":status,"latencyMs":row["latestCheck"]["latencyMs"]}));
    }
    let checked = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    Ok(Json(
        json!({"status":overall,"services":services,"checkedAt":checked}),
    ))
}

async fn list_services(State(state): State<App>) -> Result<Json<Vec<Map<String, Value>>>, Error> {
    state.store.services(false).await.map(Json).map_err(|_| {
        state.failed(
            "status.error.listServicesFailed",
            "Failed to list services.",
        )
    })
}

async fn get_service(
    State(state): State<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Error> {
    let id = id.parse().map_err(|_| state.not_found(false))?;
    let record = state
        .store
        .service(id)
        .await
        .map_err(|_| state.failed("status.error.getServiceFailed", "Failed to fetch service."))?
        .ok_or_else(|| state.not_found(false))?;
    Ok(Json(json!({"props":record})))
}

#[derive(Deserialize)]
struct IncidentsQuery {
    status: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

async fn list_incidents(
    State(state): State<App>,
    Query(query): Query<IncidentsQuery>,
) -> Result<Json<Vec<Map<String, Value>>>, Error> {
    let page = Page::from_query(
        query.limit.as_deref(),
        query.offset.as_deref(),
        NonZeroU32::new(50).expect("fixed positive page"),
        NonZeroU32::new(1000).expect("fixed positive page"),
    );
    state
        .store
        .incidents(query.status.as_deref(), page)
        .await
        .map(Json)
        .map_err(|_| {
            state.failed(
                "status.error.listIncidentsFailed",
                "Failed to list incidents.",
            )
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UptimeQuery {
    service_id: Option<String>,
}

async fn get_uptime(
    State(state): State<App>,
    Query(query): Query<UptimeQuery>,
) -> Result<Json<Vec<Map<String, Value>>>, Error> {
    let failure = || {
        state.failed(
            "status.error.getUptimeFailed",
            "Failed to fetch uptime data.",
        )
    };
    let service = query
        .service_id
        .filter(|id| !id.is_empty())
        .map(|id| id.parse())
        .transpose()
        .map_err(|_| failure())?;
    state
        .store
        .uptime(service)
        .await
        .map(Json)
        .map_err(|_| failure())
}

async fn enforce(
    state: &App,
    user: Option<Extension<ResourceUser>>,
    claims: Option<Extension<TrustedStatusClaims>>,
    signed: Option<Extension<VerifiedResourceClaims>>,
) -> Result<(), Error> {
    if state
        .admin(
            user.as_ref().map(|Extension(user)| user),
            claims.as_ref().map(|Extension(claims)| claims),
            signed.as_ref().map(|Extension(claims)| claims),
        )
        .await
    {
        Ok(())
    } else {
        Err(state.forbidden())
    }
}

async fn create_service(
    State(state): State<App>,
    user: Option<Extension<ResourceUser>>,
    claims: Option<Extension<TrustedStatusClaims>>,
    signed: Option<Extension<VerifiedResourceClaims>>,
    body: JsonBody<Value>,
) -> Result<(StatusCode, Json<Value>), Error> {
    enforce(&state, user, claims, signed).await?;
    let input: ServiceInput = state.input(body.value, &["groupName"])?;
    let service = state.store.create_service(&input).await.map_err(|_| {
        state.failed(
            "status.error.createServiceFailed",
            "Failed to create service.",
        )
    })?;
    state.track(
        "service.created",
        Map::from_iter([(
            String::from("serviceId"),
            service.get("id").cloned().unwrap_or_default(),
        )]),
    );
    Ok((StatusCode::CREATED, Json(json!({"props":service}))))
}

async fn update_service(
    State(state): State<App>,
    Path(id): Path<String>,
    user: Option<Extension<ResourceUser>>,
    claims: Option<Extension<TrustedStatusClaims>>,
    signed: Option<Extension<VerifiedResourceClaims>>,
    body: JsonBody<Value>,
) -> Result<Json<Value>, Error> {
    enforce(&state, user, claims, signed).await?;
    let id = id.parse().map_err(|_| state.not_found(false))?;
    let failure = || {
        state.failed(
            "status.error.updateServiceFailed",
            "Failed to update service.",
        )
    };
    if !state
        .store
        .exists("services", id)
        .await
        .map_err(|_| failure())?
    {
        return Err(state.not_found(false));
    }
    let input: ServicePatch = state.input(
        body.value,
        &[
            "name",
            "url",
            "method",
            "expectedStatus",
            "timeoutMs",
            "intervalMs",
            "groupName",
            "enabled",
        ],
    )?;
    if input.url.as_deref().is_some_and(|url| !valid_url(url)) {
        return Err(state.validation("url: Invalid URL".to_owned()));
    }
    let service = state
        .store
        .update_service(id, &input.with_http_defaults())
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| state.not_found(false))?;
    state.track(
        "service.updated",
        Map::from_iter([(String::from("serviceId"), json!(id))]),
    );
    Ok(Json(json!({"props":service})))
}

async fn delete_service(
    State(state): State<App>,
    Path(id): Path<String>,
    user: Option<Extension<ResourceUser>>,
    claims: Option<Extension<TrustedStatusClaims>>,
    signed: Option<Extension<VerifiedResourceClaims>>,
) -> Result<Json<Value>, Error> {
    enforce(&state, user, claims, signed).await?;
    let id: Uuid = id.parse().map_err(|_| state.not_found(false))?;
    if !state.store.delete_service(id).await.map_err(|_| {
        state.failed(
            "status.error.deleteServiceFailed",
            "Failed to delete service.",
        )
    })? {
        return Err(state.not_found(false));
    }
    state.track(
        "service.deleted",
        Map::from_iter([(String::from("serviceId"), json!(id))]),
    );
    Ok(Json(json!({"props":{"id":id}})))
}

async fn create_incident(
    State(state): State<App>,
    user: Option<Extension<ResourceUser>>,
    claims: Option<Extension<TrustedStatusClaims>>,
    signed: Option<Extension<VerifiedResourceClaims>>,
    body: JsonBody<Value>,
) -> Result<(StatusCode, Json<Value>), Error> {
    enforce(&state, user, claims, signed).await?;
    let input: IncidentInput = state.input(body.value, &["description"])?;
    let incident = state.store.create_incident(&input).await.map_err(|_| {
        state.failed(
            "status.error.createIncidentFailed",
            "Failed to create incident.",
        )
    })?;
    state.track(
        "incident.created",
        Map::from_iter([
            (
                String::from("incidentId"),
                incident.get("id").cloned().unwrap_or_default(),
            ),
            (String::from("serviceId"), json!(input.service_id)),
        ]),
    );
    Ok((StatusCode::CREATED, Json(json!({"props":incident}))))
}

async fn update_incident(
    State(state): State<App>,
    Path(id): Path<String>,
    user: Option<Extension<ResourceUser>>,
    claims: Option<Extension<TrustedStatusClaims>>,
    signed: Option<Extension<VerifiedResourceClaims>>,
    body: JsonBody<Value>,
) -> Result<Json<Value>, Error> {
    enforce(&state, user, claims, signed).await?;
    let id: Uuid = id.parse().map_err(|_| state.not_found(true))?;
    let failure = || {
        state.failed(
            "status.error.updateIncidentFailed",
            "Failed to update incident.",
        )
    };
    if !state
        .store
        .exists("incidents", id)
        .await
        .map_err(|_| failure())?
    {
        return Err(state.not_found(true));
    }
    let input: IncidentPatch = state.input(
        body.value,
        &["title", "description", "severity", "status", "resolvedAt"],
    )?;
    let incident = state
        .store
        .update_incident(id, &input)
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| state.not_found(true))?;
    let mut event = Map::from_iter([(String::from("incidentId"), json!(id))]);
    if let Some(status) = input.status {
        event.insert("status".to_owned(), json!(status));
    }
    state.track("incident.updated", event);
    Ok(Json(json!({"props":incident})))
}
