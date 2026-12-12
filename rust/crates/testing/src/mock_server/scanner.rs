//! Static handler scanner for Express/TypeScript API handler files.

use std::{collections::BTreeSet, fs, io, path::Path};

use indexmap::IndexMap;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::semantic::{ZodConstraints, ZodSchemaDefinition};

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResponseHint {
    pub is_list: bool,
    pub is_paginated: bool,
    pub has_nested_resources: bool,
    pub resource_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_single_object: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_fields: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScannedEndpoint {
    pub method: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_schema: Option<ZodSchemaDefinition>,
    pub requires_auth: bool,
    pub response_hints: ResponseHint,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandlerScanResult {
    pub app_type: String,
    pub endpoints: Vec<ScannedEndpoint>,
    pub resources: Vec<String>,
}

const PAGINATION_KEYS: &[&str] = &[
    "data",
    "total",
    "page",
    "limit",
    "perPage",
    "hasMore",
    "nextCursor",
    "count",
];

/// Scan Express TypeScript handler files in `handlers_path` and extract endpoint definitions.
pub fn scan_handlers(handlers_path: &Path, app_type: &str) -> io::Result<HandlerScanResult> {
    if !handlers_path.exists() {
        return Ok(HandlerScanResult {
            app_type: app_type.to_owned(),
            endpoints: Vec::new(),
            resources: Vec::new(),
        });
    }

    let index_path = handlers_path.join("index.ts");
    let index_source = if index_path.exists() {
        fs::read_to_string(&index_path)?
    } else {
        String::new()
    };

    let router_use_re =
        Regex::new(r#"router\.use\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)\s*\)"#).expect("router.use re");
    let mut prefix_map: IndexMap<String, String> = IndexMap::new();
    for caps in router_use_re.captures_iter(&index_source) {
        prefix_map.insert(caps[2].to_owned(), caps[1].to_owned());
    }

    let router_method_re = Regex::new(
        r#"(?s)router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]\s*,\s*(.*?)\basync\b"#,
    )
    .expect("router method re");
    let next_route_re = Regex::new(r"router\.(get|post|put|patch|delete)\(").expect("next route");
    let validate_body_re = Regex::new(r"validateBody\(\s*(\w+)\s*\)").expect("validateBody re");
    let get_user_id_re =
        Regex::new(r"getUserId\(res\)|res\.locals\.session\??\.\s*userId").expect("auth re");
    let paginated_re = Regex::new(r"res\.json\(\s*\{\s*data\s*:").expect("paginated re");
    let single_param_re = Regex::new(r":\w*[Ii]d\b").expect("single param re");

    let mut files = fs::read_dir(handlers_path)?.collect::<io::Result<Vec<_>>>()?;
    files.sort_by_key(fs::DirEntry::file_name);

    let mut endpoints = Vec::new();
    let mut resources = BTreeSet::new();

    for entry in files {
        let name = entry.file_name();
        let Some(file_name) = name.to_str() else {
            continue;
        };
        if !file_name.ends_with(".ts") || file_name == "index.ts" {
            continue;
        }
        let handler_name = file_name.trim_end_matches(".ts");
        let source = fs::read_to_string(entry.path())?;
        let normalized_name = handler_name.replace('-', "");

        let prefix = prefix_map
            .iter()
            .find_map(|(var, route_prefix)| {
                (var == handler_name || *var == normalized_name).then(|| route_prefix.clone())
            })
            .unwrap_or_else(|| format!("/{handler_name}"));

        resources.insert(handler_name.to_owned());
        let schemas = parse_zod_schemas(&source);
        let has_auth = get_user_id_re.is_match(&source);
        let file_paginated = paginated_re.is_match(&source);

        for caps in router_method_re.captures_iter(&source) {
            let full_match = caps.get(0).expect("full match");
            let method = caps[1].to_ascii_uppercase();
            let route_path = &caps[2];
            let middleware_chain = &caps[3];

            let raw_full = if route_path == "/" {
                prefix.clone()
            } else {
                format!("{prefix}{route_path}")
            };
            let full_path = collapse_slashes(&raw_full);

            let body_schema = validate_body_re
                .captures(middleware_chain)
                .and_then(|c| schemas.get(&c[1]).cloned());

            let after = full_match.end();
            let handler_end = next_route_re
                .find(&source[after..])
                .map_or(source.len(), |m| after + m.start());
            let handler_body = &source[full_match.start()..handler_end];
            let shape = extract_response_shape(handler_body);

            let is_paginated = (file_paginated && method == "GET" && route_path == "/")
                || shape.is_paginated_envelope;
            let is_single = single_param_re.is_match(&full_path);
            let is_report = full_path.contains("/reports/") || full_path.contains("/storefront/");
            let is_single_object = shape.is_single_object
                && method == "GET"
                && !is_single
                && !is_report
                && !is_paginated;
            let is_list = method == "GET" && !is_single && !is_report && !is_single_object;
            let resource_name = if is_report {
                "reports".to_owned()
            } else {
                handler_name.to_owned()
            };

            endpoints.push(ScannedEndpoint {
                method,
                path: full_path,
                body_schema,
                requires_auth: has_auth,
                response_hints: ResponseHint {
                    is_list,
                    is_paginated,
                    has_nested_resources: source.contains("Promise.all")
                        || source.contains("findMany"),
                    resource_name,
                    is_single_object: Some(is_single_object),
                    response_fields: is_single_object.then_some(shape.response_fields),
                },
            });
        }
    }

    Ok(HandlerScanResult {
        app_type: app_type.to_owned(),
        endpoints,
        resources: resources.into_iter().collect(),
    })
}

fn collapse_slashes(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_slash = false;
    for ch in path.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    out
}

struct ExtractedShape {
    is_single_object: bool,
    response_fields: Vec<String>,
    is_paginated_envelope: bool,
}

fn extract_response_shape(body: &str) -> ExtractedShape {
    let status_before_re = Regex::new(r"\.status\([^)]*\)\s*\.?\s*$").expect("status before re");
    let mut best: Vec<String> = Vec::new();
    let mut is_paginated_envelope = false;

    let mut from = 0usize;
    while let Some(rel) = body[from..].find("res.json(") {
        let idx = from + rel;
        from = idx + 9;
        let before_start = idx.saturating_sub(60);
        if status_before_re.is_match(&body[before_start..idx]) {
            continue;
        }
        let mut cursor = idx + 9;
        let bytes = body.as_bytes();
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if bytes.get(cursor) != Some(&b'{') {
            continue;
        }
        let Some(inner) = match_balanced(body, cursor, b'{', b'}') else {
            continue;
        };
        let keys = parse_top_level_keys(inner);
        if keys.is_empty() || (keys.len() == 1 && keys[0] == "error") {
            continue;
        }
        if keys.iter().any(|k| k == "data")
            && keys.iter().all(|k| PAGINATION_KEYS.contains(&k.as_str()))
        {
            is_paginated_envelope = true;
            continue;
        }
        if keys.len() > best.len() {
            best = keys;
        }
    }
    ExtractedShape {
        is_single_object: !best.is_empty(),
        response_fields: best,
        is_paginated_envelope,
    }
}

fn match_balanced(text: &str, open_idx: usize, open: u8, close: u8) -> Option<&str> {
    let bytes = text.as_bytes();
    let mut depth = 0usize;
    let mut quote: Option<u8> = None;
    let mut i = open_idx;
    while i < bytes.len() {
        let c = bytes[i];
        if let Some(q) = quote {
            if c == b'\\' {
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if matches!(c, b'\'' | b'"' | b'`') {
            quote = Some(c);
        } else if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some(&text[open_idx + 1..i]);
            }
        }
        i += 1;
    }
    None
}

fn parse_top_level_keys(inner: &str) -> Vec<String> {
    let key_re = Regex::new(r"^([A-Za-z_$][\w$]*)\s*(:|$)").expect("key re");
    let bytes = inner.as_bytes();
    let mut depth = 0usize;
    let mut quote: Option<u8> = None;
    let mut start = 0usize;
    let mut segments = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let c = bytes[i];
        if let Some(q) = quote {
            if c == b'\\' {
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if matches!(c, b'\'' | b'"' | b'`') {
            quote = Some(c);
        } else if matches!(c, b'{' | b'[' | b'(') {
            depth += 1;
        } else if matches!(c, b'}' | b']' | b')') {
            depth = depth.saturating_sub(1);
        } else if c == b',' && depth == 0 {
            segments.push(&inner[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    segments.push(&inner[start..]);

    let mut keys = Vec::new();
    for seg in segments {
        let trimmed = seg.trim();
        if trimmed.is_empty() || trimmed.starts_with("...") {
            continue;
        }
        if let Some(caps) = key_re.captures(trimmed) {
            keys.push(caps[1].to_owned());
        }
    }
    keys
}

fn parse_zod_schemas(source: &str) -> IndexMap<String, ZodSchemaDefinition> {
    let object_re =
        Regex::new(r"(?s)const\s+(\w+)\s*=\s*z\.object\(\{(.*?)\}\)").expect("zod object re");
    let field_re = Regex::new(r#"(\w+)\s*:\s*z\.(\w+)\(([^)]*)\)([.\w()'"]*)"#).expect("field re");
    let mut schemas = IndexMap::new();
    for caps in object_re.captures_iter(source) {
        let name = caps[1].to_owned();
        let body = &caps[2];
        let mut shape = IndexMap::new();
        for field in field_re.captures_iter(body) {
            shape.insert(
                field[1].to_owned(),
                parse_zod_field(&field[2], &field[3], &field[4]),
            );
        }
        schemas.insert(
            name,
            ZodSchemaDefinition {
                schema_type: "ZodObject".to_owned(),
                shape: Some(shape),
                enum_values: None,
                default_value: None,
                inner_type: None,
                element_type: None,
                constraints: None,
            },
        );
    }
    schemas
}

fn parse_zod_field(zod_type: &str, args: &str, chain: &str) -> ZodSchemaDefinition {
    if chain.contains(".optional()") {
        let inner = parse_zod_field(zod_type, args, &chain.replacen(".optional()", "", 1));
        return ZodSchemaDefinition {
            schema_type: "ZodOptional".to_owned(),
            shape: None,
            enum_values: None,
            default_value: None,
            inner_type: Some(Box::new(inner)),
            element_type: None,
            constraints: None,
        };
    }
    if chain.contains(".nullable()") {
        let inner = parse_zod_field(zod_type, args, &chain.replacen(".nullable()", "", 1));
        return ZodSchemaDefinition {
            schema_type: "ZodNullable".to_owned(),
            shape: None,
            enum_values: None,
            default_value: None,
            inner_type: Some(Box::new(inner)),
            element_type: None,
            constraints: None,
        };
    }
    let default_re = Regex::new(r"\.default\(([^)]+)\)").expect("default re");
    if let Some(caps) = default_re.captures(chain) {
        let full = caps.get(0).expect("match").as_str();
        let raw = &caps[1];
        let inner = parse_zod_field(zod_type, args, &chain.replacen(full, "", 1));
        let default_value = serde_json::from_str::<Value>(&raw.replace('\'', "\""))
            .unwrap_or_else(|_| Value::String(raw.to_owned()));
        return ZodSchemaDefinition {
            schema_type: "ZodDefault".to_owned(),
            shape: None,
            enum_values: None,
            default_value: Some(default_value),
            inner_type: Some(Box::new(inner)),
            element_type: None,
            constraints: None,
        };
    }

    let min_re = Regex::new(r"\.min\((\d+)\)").expect("min re");
    let max_re = Regex::new(r"\.max\((\d+)\)").expect("max re");
    let constraints = ZodConstraints {
        min: min_re
            .captures(chain)
            .and_then(|c| c[1].parse::<f64>().ok()),
        max: max_re
            .captures(chain)
            .and_then(|c| c[1].parse::<f64>().ok()),
        positive: chain.contains(".positive()").then_some(true),
        int: chain.contains(".int()").then_some(true),
        min_length: None,
        max_length: None,
    };

    match zod_type {
        "string" => ZodSchemaDefinition {
            schema_type: "ZodString".to_owned(),
            shape: None,
            enum_values: None,
            default_value: None,
            inner_type: None,
            element_type: None,
            constraints: Some(constraints),
        },
        "number" => ZodSchemaDefinition {
            schema_type: "ZodNumber".to_owned(),
            shape: None,
            enum_values: None,
            default_value: None,
            inner_type: None,
            element_type: None,
            constraints: Some(constraints),
        },
        "boolean" => ZodSchemaDefinition {
            schema_type: "ZodBoolean".to_owned(),
            shape: None,
            enum_values: None,
            default_value: None,
            inner_type: None,
            element_type: None,
            constraints: None,
        },
        "enum" => {
            let enum_re = Regex::new(r"\[\s*([^\]]+)\s*\]").expect("enum re");
            let values = enum_re
                .captures(args)
                .map(|c| {
                    c[1].split(',')
                        .map(|v| v.trim().trim_matches(['\'', '"']).to_owned())
                        .filter(|v| !v.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            ZodSchemaDefinition {
                schema_type: "ZodEnum".to_owned(),
                shape: None,
                enum_values: Some(values),
                default_value: None,
                inner_type: None,
                element_type: None,
                constraints: None,
            }
        }
        "array" => {
            let elem_re = Regex::new(r"z\.(\w+)\(").expect("array elem re");
            let element_type = elem_re.captures(args).map_or_else(
                || "ZodUnknown".to_owned(),
                |c| {
                    let mut chars = c[1].chars();
                    match chars.next() {
                        Some(first) => {
                            format!("Zod{}{}", first.to_ascii_uppercase(), chars.as_str())
                        }
                        None => "ZodUnknown".to_owned(),
                    }
                },
            );
            ZodSchemaDefinition {
                schema_type: "ZodArray".to_owned(),
                shape: None,
                enum_values: None,
                default_value: None,
                inner_type: None,
                element_type: Some(Box::new(ZodSchemaDefinition {
                    schema_type: element_type,
                    shape: None,
                    enum_values: None,
                    default_value: None,
                    inner_type: None,
                    element_type: None,
                    constraints: None,
                })),
                constraints: None,
            }
        }
        "object" => ZodSchemaDefinition {
            schema_type: "ZodObject".to_owned(),
            shape: Some(IndexMap::new()),
            enum_values: None,
            default_value: None,
            inner_type: None,
            element_type: None,
            constraints: None,
        },
        _ => ZodSchemaDefinition {
            schema_type: "ZodUnknown".to_owned(),
            shape: None,
            enum_values: None,
            default_value: None,
            inner_type: None,
            element_type: None,
            constraints: None,
        },
    }
}
