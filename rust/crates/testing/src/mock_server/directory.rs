use std::{fs, io, path::Path};

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    Endpoint, Fixture, FixtureSet,
    scanner::{ScannedEndpoint, scan_handlers},
    seed::round,
    semantic::synthesize_single_object,
};

#[derive(Deserialize)]
#[serde(untagged)]
enum Contents {
    Records(Vec<Value>),
    Object(IndexMap<String, Value>),
    Other(serde::de::IgnoredAny),
}

type Fixtures = IndexMap<String, Fixture>;

impl FixtureSet {
    /// Read JSON fixtures and build the standard CRUD, cart and report routes.
    /// The directory is read again on each call so an edited fixture takes effect on restart.
    pub fn from_directory(path: &Path, app_type: Option<&str>) -> io::Result<Option<Self>> {
        let listing = match fs::read_dir(path) {
            Ok(listing) => listing,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut files = listing.collect::<io::Result<Vec<_>>>()?;
        files.sort_by_key(fs::DirEntry::file_name);
        let mut resources = IndexMap::new();
        let mut reports = IndexMap::new();
        let mut saw_fixture = false;
        for file in files {
            let file_name = file.file_name();
            let Some(name) = file_name
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
            else {
                continue;
            };
            saw_fixture = true;
            let path = file.path();
            let source = fs::read(&path)?;
            let contents = serde_json::from_slice::<Contents>(&source).map_err(|error| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Invalid JSON in fixture file {}: {error}", path.display()),
                )
            })?;
            match contents {
                Contents::Records(records) => {
                    resources.insert(name.to_owned(), records);
                }
                Contents::Object(object) if matches!(name, "reports" | "storefront" | "admin") => {
                    for (key, value) in object {
                        let key = if name == "reports" {
                            key.strip_prefix('/').unwrap_or(&key).to_owned()
                        } else {
                            format!("{name}/{key}")
                        };
                        if name == "admin"
                            && let Value::Array(records) = value
                        {
                            resources.insert(key, records);
                        } else {
                            reports.insert(key, value);
                        }
                    }
                }
                Contents::Object(object) => {
                    resources.insert(
                        name.to_owned(),
                        vec![Value::Object(object.into_iter().collect())],
                    );
                }
                Contents::Other(_) => {}
            }
        }
        if !saw_fixture {
            return Ok(None);
        }
        let mut fixtures = Fixtures::new();
        sort_array_keys(&mut resources);
        for (resource, records) in resources {
            if resource == "cart" {
                cart_fixtures(&mut fixtures, records);
            } else {
                resource_fixtures(&mut fixtures, &resource, records);
            }
        }
        sort_array_keys(&mut reports);
        for (report, data) in reports {
            let route = if report.contains('/') {
                format!("/api/{report}")
            } else {
                format!("/api/reports/{report}")
            };
            let empty = if data.is_array() {
                json!([])
            } else {
                json!({})
            };
            insert(&mut fixtures, "GET", &route, data, empty);
        }
        let app_type = app_type.unwrap_or_else(|| {
            path.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default()
        });
        Ok(Some(Self {
            app_type: app_type.to_owned(),
            endpoints: fixtures.into_iter().collect(),
        }))
    }

    /// Build directory fixtures and optionally enrich them with scanned Express handler endpoints,
    /// matching `buildMockFixtureSet` in `@molecule/api-mock-server`.
    pub fn from_directory_and_handlers(
        fixtures_dir: &Path,
        handlers_dir: Option<&Path>,
        app_type: Option<&str>,
    ) -> io::Result<Option<Self>> {
        let Some(mut set) = Self::from_directory(fixtures_dir, app_type)? else {
            return Ok(None);
        };
        let Some(handlers_dir) = handlers_dir.filter(|path| path.exists()) else {
            return Ok(Some(set));
        };
        let scan = scan_handlers(handlers_dir, &set.app_type)?;
        let mut by_key: IndexMap<String, Fixture> = set.endpoints.into_iter().collect();
        let norm_key = |method: &str, path: &str| {
            let api_path = if path.starts_with("/api") {
                path.to_owned()
            } else {
                format!("/api{path}")
            };
            format!("{} {api_path}", method.to_ascii_uppercase())
        };
        for endpoint in scan.endpoints {
            let key = norm_key(&endpoint.method, &endpoint.path);
            if let Some(existing) = by_key.get_mut(&key) {
                if endpoint.response_hints.is_paginated
                    && let Value::Array(arr) = &existing.success_response
                {
                    let total = arr.len();
                    existing.success_response = json!({"data": arr, "total": total});
                    existing.empty_response = json!({"data": [], "total": 0});
                }
            } else {
                let fixture = build_scanned_fixture(&set.app_type, &endpoint, &by_key);
                by_key.insert(key, fixture);
            }
        }
        set.endpoints = by_key.into_iter().collect();
        Ok(Some(set))
    }
}

fn build_scanned_fixture(
    app_type: &str,
    endpoint: &ScannedEndpoint,
    existing: &IndexMap<String, Fixture>,
) -> Fixture {
    let api_path = if endpoint.path.starts_with("/api") {
        endpoint.path.clone()
    } else {
        format!("/api{}", endpoint.path)
    };
    let ep = Endpoint {
        method: endpoint.method.clone(),
        path: api_path.clone(),
    };
    let error_response = json!({"error": "Internal server error"});

    if endpoint.method == "GET"
        && endpoint.response_hints.is_single_object.unwrap_or(false)
        && let Some(fields) = endpoint.response_hints.response_fields.as_deref()
        && !fields.is_empty()
    {
        return Fixture {
            endpoint: ep,
            success_response: synthesize_single_object(fields, app_type, &endpoint.path),
            empty_response: json!({}),
            error_response,
        };
    }

    let resource = &endpoint.response_hints.resource_name;
    let records = existing
        .get(&format!("GET /api/{resource}"))
        .or_else(|| existing.get(&format!("GET /api/{resource}s")))
        .and_then(|fixture| fixture.success_response.as_array())
        .cloned()
        .unwrap_or_default();

    match endpoint.method.as_str() {
        "GET" => {
            if endpoint.path.contains(":id")
                || endpoint.path.contains(":itemId")
                || endpoint.path.contains(":productId")
            {
                Fixture {
                    endpoint: ep,
                    success_response: records.first().cloned().unwrap_or_else(|| json!({})),
                    empty_response: Value::Null,
                    error_response,
                }
            } else if endpoint.response_hints.is_paginated {
                let total = records.len();
                Fixture {
                    endpoint: ep,
                    success_response: json!({"data": records, "total": total, "page": 1, "limit": 20}),
                    empty_response: json!({"data": [], "total": 0, "page": 1, "limit": 20}),
                    error_response,
                }
            } else {
                Fixture {
                    endpoint: ep,
                    success_response: Value::Array(records),
                    empty_response: json!([]),
                    error_response,
                }
            }
        }
        "POST" => {
            let created = records
                .first()
                .cloned()
                .unwrap_or_else(|| json!({"id": "new-id"}));
            Fixture {
                endpoint: ep,
                success_response: created.clone(),
                empty_response: created,
                error_response,
            }
        }
        "PUT" | "PATCH" => {
            let updated = records
                .first()
                .cloned()
                .unwrap_or_else(|| json!({"id": "updated-id"}));
            Fixture {
                endpoint: ep,
                success_response: updated.clone(),
                empty_response: updated,
                error_response,
            }
        }
        _ => Fixture {
            endpoint: ep,
            success_response: Value::Null,
            empty_response: Value::Null,
            error_response,
        },
    }
}

// JavaScript enumerates canonical array-index property names ahead of other keys.
fn sort_array_keys<T>(values: &mut IndexMap<String, T>) {
    fn key(value: &str) -> u32 {
        value
            .parse::<u32>()
            .ok()
            .filter(|index| index.to_string() == value)
            .unwrap_or(u32::MAX)
    }
    values.sort_by(|left, _, right, _| key(left).cmp(&key(right)));
}

fn resource_fixtures(fixtures: &mut Fixtures, resource: &str, records: Vec<Value>) {
    let base = format!("/api/{resource}");
    let detail = format!("{base}/:id");
    let item = records
        .first()
        .filter(|item| !item.is_null())
        .cloned()
        .unwrap_or_else(|| json!({}));
    insert(fixtures, "GET", &base, Value::Array(records), json!([]));
    insert(fixtures, "GET", &detail, item.clone(), Value::Null);
    for (method, route) in [("POST", &base), ("PUT", &detail), ("PATCH", &detail)] {
        insert(fixtures, method, route, item.clone(), item.clone());
    }
    insert(fixtures, "DELETE", &detail, Value::Null, Value::Null);
}

fn cart_fixtures(fixtures: &mut Fixtures, records: Vec<Value>) {
    let subtotal = records.iter().fold(0.0, |sum, item| {
        let quantity = item["quantity"].as_f64().unwrap_or(1.0);
        let price = item["product"]["price"].as_f64().unwrap_or_default();
        sum + quantity * price
    });
    let shipping = if subtotal > 0.0 { 500 } else { 0 };
    let tax = round(subtotal * 0.08);
    let cart = json!({
        "items": records,
        "subtotal": subtotal,
        "shipping": shipping,
        "tax": tax,
        "total": subtotal + f64::from(shipping) + tax,
    });
    let empty = json!({"items":[], "subtotal":0, "shipping":0, "tax":0, "total":0});
    insert(fixtures, "GET", "/api/cart", cart.clone(), empty.clone());
    insert(fixtures, "POST", "/api/cart", cart.clone(), cart.clone());
    let mut promo = cart.clone();
    promo["promoApplied"] = json!(true);
    promo["discount"] = json!(round(subtotal * 0.1));
    insert(fixtures, "POST", "/api/cart/promo", promo, cart).error_response =
        json!({"error":"Invalid promo code"});
    insert(fixtures, "DELETE", "/api/cart/:id", empty.clone(), empty);
}

fn insert<'a>(
    fixtures: &'a mut Fixtures,
    method: &str,
    route: &str,
    success_response: Value,
    empty_response: Value,
) -> &'a mut Fixture {
    let key = format!("{method} {route}");
    let fixture = fixtures.entry(key).or_insert_with(|| Fixture {
        endpoint: Endpoint {
            method: method.to_owned(),
            path: route.to_owned(),
        },
        success_response: Value::Null,
        empty_response: Value::Null,
        error_response: json!({"error":"Internal server error"}),
    });
    fixture.success_response = success_response;
    fixture.empty_response = empty_response;
    fixture
}
