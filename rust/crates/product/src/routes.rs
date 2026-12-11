use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    database::Parameter,
    i18n::{TranslateOptions, translate},
    middleware::body::JsonBody,
    resource::Error,
};
use molecule_api_auth::{
    Auth, ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
};
use molecule_api_utilities::slug::slugify;
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use crate::{
    ProductStore,
    store::{Fields, Record, column, optional_int, optional_text, slug_options},
};

const MAX_SAFE_PRICE: i64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Default)]
pub struct TrustedProductClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

#[derive(Clone)]
struct App {
    store: ProductStore,
    registry: Arc<Registry>,
}

pub struct Products {
    auth: Auth,
    app: App,
}

impl Products {
    pub fn new(store: ProductStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            app: App { store, registry },
        }
    }

    pub fn router(&self) -> Router {
        let writes = Router::new()
            .route("/products", post(create))
            .route("/products/{id}", patch(update).delete(remove))
            .route("/products/{id}/variants", post(create_variant))
            .route_layer(middleware::from_fn_with_state(
                self.app.clone(),
                require_admin,
            ))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ));
        Router::new()
            .route("/products", get(list))
            .route("/products/{id}", get(read))
            .route("/products/{id}/variants", get(list_variants))
            .merge(writes)
            .with_state(self.app.clone())
    }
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
    let claims = request
        .extensions()
        .get::<TrustedProductClaims>()
        .is_some_and(|claims| {
            claims.user == user
                && (claims.is_admin
                    || claims.role.as_deref() == Some("admin")
                    || claims.roles.iter().any(|role| role == "admin")
                    || claims
                        .permissions
                        .iter()
                        .any(|value| matches!(value.as_str(), "admin" | "product:manage")))
        });
    let signed = request
        .extensions()
        .get::<VerifiedResourceClaims>()
        .is_some_and(|claims| claims.grants_admin(user, "product:manage"));
    if !claims && !signed && !can_manage_resource(&app.registry, user, "product").await {
        return Err(app.error(
            StatusCode::FORBIDDEN,
            "product.error.forbidden",
            "Admin access required to manage products",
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

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "product.error.notFound",
            "Product not found",
        )
    }

    fn id(&self, value: &str) -> Result<Uuid, Error> {
        value.parse().map_err(|_| self.missing())
    }

    fn invalid(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "resource.error.invalidValue",
            "Invalid product information",
        )
    }

    fn invalid_price(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "product.error.invalidPrice",
            "A valid price is required",
        )
    }

    fn update_failed(&self) -> Error {
        self.failed("product.error.updateFailed", "Failed to update product")
    }

    fn invalid_name(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "product.error.invalidName",
            "Product name is invalid",
        )
    }

    fn name<'a>(&self, body: &'a Value, variant: bool) -> Result<&'a str, Error> {
        let name = body
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if name.is_empty() {
            let (key, fallback) = if variant {
                (
                    "product.error.variantNameRequired",
                    "Variant name is required",
                )
            } else {
                ("product.error.nameRequired", "Product name is required")
            };
            return Err(self.error(StatusCode::BAD_REQUEST, key, fallback));
        }
        Ok(name)
    }

    fn bounded_name<'a>(&self, name: &'a str) -> Result<&'a str, Error> {
        if name.chars().count() > 255 {
            return Err(self.invalid_name());
        }
        Ok(name)
    }

    fn fields<'a>(
        &self,
        body: &'a Value,
        variant: bool,
        invalid_price: fn(&Self) -> Error,
    ) -> Result<Fields<'a>, Error> {
        let mut fields = Vec::new();
        for (name, maximum) in [
            ("sku", 100),
            ("description", usize::MAX),
            ("imageUrl", 2048),
        ] {
            if variant && name != "sku" {
                continue;
            }
            if let Some(value) = body.get(name) {
                let value = if value.is_null() {
                    None
                } else {
                    Some(
                        value
                            .as_str()
                            .filter(|value| value.chars().count() <= maximum)
                            .ok_or_else(|| self.invalid())?,
                    )
                };
                if name == "imageUrl" && value.is_some_and(|value| !safe_image(value)) {
                    return Err(self.invalid());
                }
                fields.push((column(name), optional_text(value)));
            }
        }
        if let Some(value) = body.get("inventory") {
            let inventory = if value.is_null() {
                None
            } else {
                Some(
                    nonnegative_integer(value, i64::from(i32::MAX))
                        .ok_or_else(|| self.invalid())?,
                )
            };
            fields.push((column("inventory"), optional_int(inventory)));
        }
        if let Some(value) = body.get("price") {
            let price = if variant && value.is_null() {
                None
            } else {
                Some(
                    nonnegative_integer(value, MAX_SAFE_PRICE)
                        .ok_or_else(|| invalid_price(self))?,
                )
            };
            fields.push((column("price"), optional_int(price)));
        }
        if !variant {
            if let Some(value) = body.get("currency") {
                let currency = value
                    .as_str()
                    .filter(|value| {
                        value.len() == 3 && value.bytes().all(|byte| byte.is_ascii_alphabetic())
                    })
                    .ok_or_else(|| self.invalid())?;
                fields.push((column("currency"), Parameter::Text(currency)));
            }
            if let Some(value) = body.get("status") {
                let status = value
                    .as_str()
                    .filter(|value| matches!(*value, "active" | "archived" | "draft"))
                    .ok_or_else(|| self.invalid())?;
                fields.push((column("status"), Parameter::Text(status)));
            }
        }
        Ok(fields)
    }
}

fn nonnegative_integer(value: &Value, maximum: i64) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (0.0..=maximum as f64).contains(&number)).then_some(number as i64)
}

fn safe_image(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

async fn create(
    State(app): State<App>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Record>), Error> {
    let name = app.name(&body, false)?;
    if body
        .get("price")
        .and_then(|value| nonnegative_integer(value, MAX_SAFE_PRICE))
        .is_none()
    {
        return Err(app.invalid_price());
    }
    let name = app.bounded_name(name)?;
    if slugify(name, &slug_options()).is_empty() {
        return Err(app.invalid_name());
    }
    let mut fields = app.fields(&body, false, App::invalid_price)?;
    fields.push((column("name"), Parameter::Text(name)));
    let record = app
        .store
        .create(name, fields)
        .await
        .map_err(|_| app.failed("product.error.createFailed", "Failed to create product"))?;
    Ok((StatusCode::CREATED, Json(record)))
}

async fn update(
    State(app): State<App>,
    Path(id): Path<String>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<Json<Record>, Error> {
    let id = app.id(&id)?;
    // Preserve the published update error while validating prices before a database write.
    let mut fields = app.fields(&body, false, App::update_failed)?;
    if let Some(name) = body.get("name") {
        let name = app.bounded_name(name.as_str().ok_or_else(|| app.invalid())?)?;
        fields.push((column("name"), Parameter::Text(name)));
    }
    let record = app
        .store
        .patch(id, fields)
        .await
        .map_err(|_| app.update_failed())?
        .ok_or_else(|| app.missing())?;
    Ok(Json(record))
}

async fn list(State(app): State<App>, RawQuery(query): RawQuery) -> Result<Json<Value>, Error> {
    let mut status: Option<String> = None;
    let mut page = None;
    let mut per_page = None;
    for (key, value) in url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
    {
        match key.as_ref() {
            "status" => {
                if let Some(previous) = &mut status {
                    previous.push(',');
                    previous.push_str(&value);
                } else {
                    status = Some(value.into_owned());
                }
            }
            "page" if page.is_none() => page = Some(value),
            "perPage" if per_page.is_none() => per_page = Some(value),
            _ => {}
        }
    }
    let page = Page::from_query(page.as_deref(), None, NonZeroU32::MIN, NonZeroU32::MAX)
        .limit
        .get();
    let mut pagination = Page::from_query(
        per_page.as_deref(),
        None,
        NonZeroU32::new(20).expect("positive default page size"),
        NonZeroU32::new(100).expect("positive maximum page size"),
    );
    pagination.offset = (page - 1).saturating_mul(pagination.limit.get());
    let data = app
        .store
        .list(status.as_deref(), pagination)
        .await
        .map_err(|_| app.failed("product.error.listFailed", "Failed to list products"))?;
    Ok(Json(
        json!({"data":data,"page":page,"perPage":pagination.limit.get()}),
    ))
}

async fn read(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Record>, Error> {
    let product = app
        .store
        .read(app.id(&id)?)
        .await
        .map_err(|_| app.failed("product.error.readFailed", "Failed to read product"))?
        .ok_or_else(|| app.missing())?;
    Ok(Json(product))
}

async fn remove(State(app): State<App>, Path(id): Path<String>) -> Result<StatusCode, Error> {
    if !app
        .store
        .delete(app.id(&id)?)
        .await
        .map_err(|_| app.failed("product.error.deleteFailed", "Failed to delete product"))?
    {
        return Err(app.missing());
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn list_variants(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Record>>, Error> {
    let id = app.id(&id)?;
    let failed = || {
        app.failed(
            "product.error.listVariantsFailed",
            "Failed to list product variants",
        )
    };
    if app.store.read(id).await.map_err(|_| failed())?.is_none() {
        return Err(app.missing());
    }
    let variants = app.store.variants(id).await.map_err(|_| failed())?;
    Ok(Json(variants))
}

async fn create_variant(
    State(app): State<App>,
    Path(id): Path<String>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Record>), Error> {
    let id = app.id(&id)?;
    let failed = || {
        app.failed(
            "product.error.createVariantFailed",
            "Failed to create product variant",
        )
    };
    if app.store.read(id).await.map_err(|_| failed())?.is_none() {
        return Err(app.missing());
    }
    let name = app.bounded_name(app.name(&body, true)?)?;
    let mut fields = app.fields(&body, true, App::invalid_price)?;
    fields.push((column("name"), Parameter::Text(name)));
    let variant = app
        .store
        .add_variant(id, fields)
        .await
        .map_err(|_| failed())?
        .ok_or_else(|| app.missing())?;
    Ok((StatusCode::CREATED, Json(variant)))
}
