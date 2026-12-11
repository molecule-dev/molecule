//! Authenticated workspaces, typed membership roles and expiring invitations.

mod model;
mod store;

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::{BodyRejection, JsonBody},
        validation::query_values,
    },
    rate_limit::{Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

pub use model::{Invite, Member, Role, Workspace};
pub use store::{Dialect, WorkspaceStore};

use model::{NewInvite, NewWorkspace, WorkspacePatch, parse_role, parse_token};
use store::{Failure, Listing};

#[derive(Clone)]
pub struct Workspaces {
    store: WorkspaceStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl Workspaces {
    pub fn new(store: WorkspaceStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/workspaces", get(list).post(create))
            .route(
                "/workspaces/{id}",
                get(get_one).patch(update).delete(remove),
            )
            .route("/workspaces/{id}/members", get(members))
            .route(
                "/workspaces/{id}/members/{user_id}",
                patch(change_role).delete(remove_member),
            )
            .route(
                "/workspaces/{id}/invites",
                post(invite)
                    .route_layer(middleware::from_fn_with_state(
                        self.invite_limit("workspace:create-invite"),
                        throttle,
                    ))
                    .get(invites),
            )
            .route(
                "/workspaces/{id}/invites/{invite_id}",
                axum::routing::delete(revoke),
            )
            .route(
                "/workspaces/invites/accept",
                post(accept).route_layer(middleware::from_fn_with_state(
                    self.invite_limit("workspace:accept-invite"),
                    throttle,
                )),
            )
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    fn invite_limit(&self, action: &'static str) -> Throttle {
        Throttle::for_resource(self.registry.clone(), move |request: &Request| {
            request
                .extensions()
                .get::<ResourceUser>()
                .map_or_else(|| action.to_owned(), |user| format!("{action}:{}", user.0))
        })
    }

    fn error(&self, code: StatusCode, key: &'static str, default: &'static str) -> Error {
        Error::new(
            code,
            key,
            translate(
                &self.registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(default),
                    ..TranslateOptions::default()
                },
            ),
        )
    }

    fn failed(&self, failure: Failure, operation: Operation) -> Error {
        let (key, message) = operation.database;
        match failure {
            Failure::Database => self.error(StatusCode::INTERNAL_SERVER_ERROR, key, message),
            Failure::Missing if operation.read => self.error(
                StatusCode::NOT_FOUND,
                "workspace.error.notFound",
                "Workspace not found",
            ),
            Failure::Missing | Failure::NotMember => self.error(
                StatusCode::FORBIDDEN,
                "workspace.error.notAMember",
                operation.role,
            ),
            Failure::InsufficientRole => self.error(
                StatusCode::FORBIDDEN,
                "workspace.error.insufficientRole",
                operation.role,
            ),
            Failure::CannotGrant => self.error(
                StatusCode::FORBIDDEN,
                "workspace.error.cannotGrantHigherRole",
                operation.grant,
            ),
            Failure::LastOwner => self.error(
                StatusCode::CONFLICT,
                "workspace.error.lastOwner",
                operation.owner,
            ),
            Failure::SlugTaken => Error::new(
                StatusCode::CONFLICT,
                "workspace.error.slugTaken",
                "Workspace slug already in use",
            ),
            Failure::InvalidInvite => self.error(
                StatusCode::BAD_REQUEST,
                "workspace.error.invalidInvite",
                "Invalid or expired invite",
            ),
        }
    }

    fn id(&self, id: &str, operation: Operation) -> Result<Uuid, Error> {
        id.parse()
            .map_err(|_| self.failed(Failure::Missing, operation))
    }
}

fn parse_input<T>(
    body: Result<JsonBody<Value>, BodyRejection>,
    parse: impl FnOnce(&Value) -> Result<T, String>,
) -> Result<T, Response> {
    let body = body.map_err(IntoResponse::into_response)?;
    parse(&body.value).map_err(|message| {
        Error::new(
            StatusCode::BAD_REQUEST,
            "workspace.error.validationFailed",
            message,
        )
        .into_response()
    })
}

#[derive(Clone, Copy)]
struct Operation {
    database: (&'static str, &'static str),
    role: &'static str,
    grant: &'static str,
    owner: &'static str,
    read: bool,
}

impl Operation {
    const fn new(key: &'static str, message: &'static str) -> Self {
        Self {
            database: (key, message),
            role: "Insufficient role for this workspace",
            grant: "Cannot assign a role higher than your own",
            owner: "Cannot demote the last owner",
            read: false,
        }
    }
}

const CREATE: Operation =
    Operation::new("workspace.error.createFailed", "Failed to create workspace");
const LIST: Operation = Operation::new("workspace.error.listFailed", "Failed to list workspaces");
const READ: Operation = Operation {
    role: "Not a member of this workspace",
    read: true,
    ..Operation::new("workspace.error.readFailed", "Failed to read workspace")
};
const UPDATE: Operation =
    Operation::new("workspace.error.updateFailed", "Failed to update workspace");
const REMOVE: Operation = Operation {
    role: "Only the owner can delete the workspace",
    ..Operation::new("workspace.error.deleteFailed", "Failed to delete workspace")
};
const MEMBERS: Operation = Operation {
    role: "Not a member of this workspace",
    ..Operation::new(
        "workspace.error.listMembersFailed",
        "Failed to list members",
    )
};
const CHANGE_ROLE: Operation = Operation::new(
    "workspace.error.updateRoleFailed",
    "Failed to update member role",
);
const REMOVE_MEMBER: Operation = Operation {
    owner: "Cannot remove the last owner",
    ..Operation::new(
        "workspace.error.removeMemberFailed",
        "Failed to remove member",
    )
};
const INVITE: Operation = Operation {
    role: "Insufficient role to invite members",
    grant: "Cannot invite with a role higher than your own",
    ..Operation::new("workspace.error.inviteFailed", "Failed to invite member")
};
const INVITES: Operation = Operation::new(
    "workspace.error.listInvitesFailed",
    "Failed to list invites",
);
const REVOKE: Operation = Operation::new("workspace.error.revokeFailed", "Failed to revoke invite");
const ACCEPT: Operation = Operation::new("workspace.error.acceptFailed", "Failed to accept invite");

#[derive(Serialize)]
struct Data<T> {
    data: Vec<T>,
}

async fn authenticate(
    State(app): State<Workspaces>,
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
                "resource.error.unauthorized",
                "Unauthorized.",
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

async fn list(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Json<Listing>, Error> {
    let query = query_values(query.as_deref().unwrap_or_default());
    let first = |name| match query.get(name) {
        Some(Value::Array(values)) => values.first().and_then(Value::as_str),
        Some(value) => value.as_str(),
        None => None,
    };
    let page = Page::from_query(
        first("limit"),
        first("offset"),
        NonZeroU32::new(20).expect("nonzero workspace page size"),
        NonZeroU32::new(500).expect("nonzero maximum workspace page size"),
    );
    app.store
        .list(user.0, page)
        .await
        .map(Json)
        .map_err(|error| app.failed(error, LIST))
}

async fn create(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    input: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Workspace>), Response> {
    app.store
        .create(user.0, parse_input(input, NewWorkspace::parse)?)
        .await
        .map(|row| (StatusCode::CREATED, Json(row)))
        .map_err(|error| app.failed(error, CREATE).into_response())
}

async fn get_one(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Workspace>, Error> {
    app.store
        .get(app.id(&id, READ)?, user.0)
        .await
        .map(Json)
        .map_err(|error| app.failed(error, READ))
}

async fn update(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    input: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Workspace>, Response> {
    let id = app.id(&id, UPDATE).map_err(IntoResponse::into_response)?;
    app.store
        .update(id, user.0, parse_input(input, WorkspacePatch::parse)?)
        .await
        .map(Json)
        .map_err(|error| app.failed(error, UPDATE).into_response())
}

async fn remove(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    app.store
        .delete(app.id(&id, REMOVE)?, user.0)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|error| app.failed(error, REMOVE))
}

async fn members(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Data<Member>>, Error> {
    app.store
        .members(app.id(&id, MEMBERS)?, user.0)
        .await
        .map(|data| Json(Data { data }))
        .map_err(|error| app.failed(error, MEMBERS))
}

async fn change_role(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path((id, target)): Path<(String, String)>,
    input: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Member>, Response> {
    let id = app
        .id(&id, CHANGE_ROLE)
        .map_err(IntoResponse::into_response)?;
    let target = app
        .id(&target, CHANGE_ROLE)
        .map_err(IntoResponse::into_response)?;
    let role = parse_input(input, parse_role)?;
    app.store
        .change_role(id, user.0, target, role)
        .await
        .map(Json)
        .map_err(|error| app.failed(error, CHANGE_ROLE).into_response())
}

async fn remove_member(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path((id, target)): Path<(String, String)>,
) -> Result<StatusCode, Error> {
    app.store
        .remove_member(
            app.id(&id, REMOVE_MEMBER)?,
            user.0,
            app.id(&target, REMOVE_MEMBER)?,
        )
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|error| app.failed(error, REMOVE_MEMBER))
}

async fn invite(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    input: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Response, Response> {
    let id = app.id(&id, INVITE).map_err(IntoResponse::into_response)?;
    let invite = app
        .store
        .invite(id, user.0, parse_input(input, NewInvite::parse)?)
        .await
        .map_err(|error| app.failed(error, INVITE).into_response())?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(invite),
    )
        .into_response())
}

async fn invites(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Response, Error> {
    let data = app
        .store
        .invites(app.id(&id, INVITES)?, user.0)
        .await
        .map_err(|error| app.failed(error, INVITES))?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(Data { data })).into_response())
}

async fn revoke(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    Path((id, invite_id)): Path<(String, String)>,
) -> Result<StatusCode, Error> {
    app.store
        .revoke(app.id(&id, REVOKE)?, user.0, app.id(&invite_id, REVOKE)?)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|error| app.failed(error, REVOKE))
}

async fn accept(
    State(app): State<Workspaces>,
    Extension(user): Extension<ResourceUser>,
    input: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Response, Response> {
    let input = input.map_err(IntoResponse::into_response)?;
    let token = parse_token(&input.value).ok_or_else(|| {
        app.error(
            StatusCode::BAD_REQUEST,
            "workspace.error.invalidInvite",
            "Invalid invite",
        )
        .into_response()
    })?;
    let member = app
        .store
        .accept(user.0, token.to_owned())
        .await
        .map_err(|error| app.failed(error, ACCEPT).into_response())?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(member)).into_response())
}
