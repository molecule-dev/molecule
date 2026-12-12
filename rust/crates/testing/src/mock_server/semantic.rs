//! Semantic field heuristics and Zod schema walker for deterministic fixture synthesis.

use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
use indexmap::IndexMap;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::seed::{FIXTURE_NOW, FixtureRandom, from_path, round};

const FIRST_NAMES: &[&str] = &[
    "Emma",
    "Liam",
    "Olivia",
    "Noah",
    "Ava",
    "James",
    "Sophia",
    "William",
    "Isabella",
    "Benjamin",
    "Mia",
    "Lucas",
    "Charlotte",
    "Henry",
    "Amelia",
    "Alexander",
    "Harper",
    "Daniel",
    "Evelyn",
    "Michael",
];

const LAST_NAMES: &[&str] = &[
    "Smith",
    "Johnson",
    "Williams",
    "Brown",
    "Jones",
    "Garcia",
    "Miller",
    "Davis",
    "Rodriguez",
    "Martinez",
    "Anderson",
    "Taylor",
    "Thomas",
    "Jackson",
    "White",
    "Harris",
    "Clark",
    "Lewis",
    "Robinson",
    "Walker",
];

const EMAIL_DOMAINS: &[&str] = &[
    "gmail.com",
    "outlook.com",
    "yahoo.com",
    "icloud.com",
    "protonmail.com",
];

const MERCHANT_NAMES: &[&str] = &[
    "Whole Foods Market",
    "Target",
    "Amazon.com",
    "Starbucks",
    "Costco",
    "Trader Joes",
    "Walmart Supercenter",
    "Shell Gas Station",
    "CVS Pharmacy",
    "Uber Eats",
    "Netflix",
    "Spotify Premium",
    "Apple Store",
    "Home Depot",
    "Chipotle Mexican Grill",
    "DoorDash",
    "Safeway",
    "Verizon Wireless",
    "Delta Air Lines",
    "Nordstrom",
    "REI Co-op",
    "Petco",
    "IKEA",
    "Sephora",
    "Nike.com",
    "Lyft",
    "AT&T",
    "United Airlines",
    "Panera Bread",
    "Best Buy",
];

const CATEGORY_NAMES: &[&str] = &[
    "Groceries",
    "Dining",
    "Transportation",
    "Entertainment",
    "Shopping",
    "Utilities",
    "Healthcare",
    "Education",
    "Travel",
    "Insurance",
    "Housing",
    "Personal Care",
    "Gifts",
    "Subscriptions",
    "Fitness",
];

const INSTITUTION_NAMES: &[&str] = &[
    "Chase",
    "Bank of America",
    "Wells Fargo",
    "Citibank",
    "US Bank",
    "Capital One",
    "TD Bank",
    "PNC Bank",
    "Ally Bank",
    "Marcus by Goldman Sachs",
    "American Express",
    "Discover",
    "Fidelity",
    "Vanguard",
    "Charles Schwab",
];

const COLORS: &[&str] = &[
    "#3B82F6", "#EF4444", "#10B981", "#F59E0B", "#8B5CF6", "#EC4899", "#06B6D4", "#F97316",
    "#6366F1", "#14B8A6",
];

const ICONS: &[&str] = &[
    "wallet",
    "credit-card",
    "bank",
    "piggy-bank",
    "chart-line",
    "receipt",
    "shopping-cart",
    "home",
    "car",
    "utensils",
    "film",
    "music",
    "book",
    "heart",
    "gift",
];

const PRODUCT_ADJECTIVES: &[&str] = &[
    "Premium",
    "Classic",
    "Ultra",
    "Pro",
    "Essential",
    "Deluxe",
    "Vintage",
    "Modern",
    "Artisan",
    "Organic",
    "Handcrafted",
];

const PRODUCT_NOUNS: &[&str] = &[
    "Headphones",
    "Backpack",
    "Watch",
    "Notebook",
    "Sneakers",
    "Sunglasses",
    "Wallet",
    "Mug",
    "Candle",
    "Blanket",
    "Jacket",
    "T-Shirt",
    "Hat",
    "Scarf",
    "Gloves",
];

const REVIEW_TITLES: &[&str] = &[
    "Absolutely love it!",
    "Great quality",
    "Worth every penny",
    "Exceeded expectations",
    "Good but not perfect",
    "Solid purchase",
    "Highly recommend",
    "Pretty decent",
    "Amazing craftsmanship",
    "Perfect gift",
];

const STREET_NAMES: &[&str] = &[
    "Main St",
    "Oak Ave",
    "Maple Dr",
    "Cedar Ln",
    "Elm St",
    "Park Blvd",
    "Washington Ave",
    "Lake Dr",
    "Hill Rd",
    "River Way",
];

const CITIES: &[&str] = &[
    "San Francisco",
    "New York",
    "Austin",
    "Denver",
    "Portland",
    "Seattle",
    "Chicago",
    "Boston",
    "Nashville",
    "Miami",
];

const STATES: &[&str] = &["CA", "NY", "TX", "CO", "OR", "WA", "IL", "MA", "TN", "FL"];
const COUNTRIES: &[&str] = &["US", "CA", "GB", "DE", "FR", "AU", "JP"];

const NOTES: &[&str] = &[
    "Regular monthly payment",
    "One-time purchase",
    "Recurring subscription",
    "Reimbursable expense",
    "Shared with roommate",
    "Tax deductible",
    "Business expense",
    "Auto-pay enrolled",
    "",
    "",
];

const SKUS: &[&str] = &[
    "SKU-001", "SKU-002", "SKU-003", "SKU-004", "SKU-005", "SKU-006", "SKU-007", "SKU-008",
    "SKU-009", "SKU-010",
];

const TAGS: &[&str] = &[
    "new",
    "sale",
    "popular",
    "limited",
    "bestseller",
    "eco-friendly",
    "handmade",
    "premium",
    "organic",
    "vegan",
];

const BODY_SENTENCES: &[&str] = &[
    "Really impressed with the quality and attention to detail.",
    "Works exactly as described. Would buy again.",
    "Good value for the price. Shipping was fast too.",
    "This has become an essential part of my daily routine.",
    "The materials feel premium and durable.",
];

const REASONS: &[&str] = &["adjustment", "restock", "return", "initial", "correction"];
const ACCOUNT_TYPES: &[&str] = &["checking", "savings", "credit", "investment"];

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ZodConstraints {
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub positive: Option<bool>,
    pub int: Option<bool>,
    pub min_length: Option<usize>,
    pub max_length: Option<usize>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ZodSchemaDefinition {
    #[serde(rename = "type")]
    pub schema_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shape: Option<IndexMap<String, ZodSchemaDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inner_type: Option<Box<ZodSchemaDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_type: Option<Box<ZodSchemaDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub constraints: Option<ZodConstraints>,
}

fn iso(date: DateTime<Utc>) -> String {
    date.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn pick_str<'a>(rng: &mut FixtureRandom, pool: &'a [&'a str]) -> &'a str {
    rng.pick(pool).copied().unwrap_or_default()
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid semantic pattern")
}

/// Apply the default semantic field-name rules to synthesize a realistic fixture value.
pub fn apply_semantic_rules(
    field_name: &str,
    rng: &mut FixtureRandom,
    index: usize,
) -> Option<Value> {
    if re(r"^id$|_id$").is_match(field_name) {
        return Some(Value::String(rng.uuid().to_string()));
    }
    if re(r"(?i)^first_?name$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, FIRST_NAMES).to_owned()));
    }
    if re(r"(?i)^last_?name$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, LAST_NAMES).to_owned()));
    }
    if re(r"(?i)^name$|^display_?name$|^full_?name$").is_match(field_name) {
        return Some(Value::String(format!(
            "{} {}",
            pick_str(rng, FIRST_NAMES),
            pick_str(rng, LAST_NAMES)
        )));
    }
    if re(r"(?i)^title$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, REVIEW_TITLES).to_owned()));
    }
    if re(r"(?i)^email$|_email$").is_match(field_name) {
        let first = pick_str(rng, FIRST_NAMES).to_ascii_lowercase();
        let last = pick_str(rng, LAST_NAMES).to_ascii_lowercase();
        let domain = pick_str(rng, EMAIL_DOMAINS);
        return Some(Value::String(format!("{first}.{last}@{domain}")));
    }
    if re(r"(?i)^amount$|^price$|^balance$|^total$|^subtotal$").is_match(field_name) {
        return Some(json!(rng.dollars(1.0, 5000.0).unwrap_or(1.0)));
    }
    if re(r"(?i)^target_amount$|^initial_balance$").is_match(field_name) {
        return Some(json!(rng.dollars(1000.0, 50000.0).unwrap_or(1000.0)));
    }
    if re(r"(?i)^current_amount$|^spent$").is_match(field_name) {
        return Some(json!(rng.dollars(0.0, 20000.0).unwrap_or(0.0)));
    }
    if re(r"(?i)^tax$").is_match(field_name) {
        return Some(json!(rng.dollars(0.0, 500.0).unwrap_or(0.0)));
    }
    if re(r"(?i)^currency$").is_match(field_name) {
        return Some(Value::String("USD".to_owned()));
    }
    if re(r"(?i)^description$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, MERCHANT_NAMES).to_owned()));
    }
    if re(r"(?i)^body$|^content$|^text$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, BODY_SENTENCES).to_owned()));
    }
    if re(r"(?i)^notes$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, NOTES).to_owned()));
    }
    if re(r"(?i)^reason$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, REASONS).to_owned()));
    }
    if re(r"(?i)^category$|^category_name$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, CATEGORY_NAMES).to_owned()));
    }
    if re(r"(?i)^institution$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, INSTITUTION_NAMES).to_owned()));
    }
    if re(r"(?i)^type$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, ACCOUNT_TYPES).to_owned()));
    }
    if re(r"(?i)^status$").is_match(field_name) {
        return Some(Value::String("active".to_owned()));
    }
    if re(r"(?i)^created_at$|^updated_at$|^date$").is_match(field_name) {
        return Some(Value::String(iso(rng
            .recent_date(90)
            .unwrap_or(FIXTURE_NOW))));
    }
    if re(r"(?i)^target_date$").is_match(field_name) {
        return Some(Value::String(iso(rng
            .future_date(365)
            .unwrap_or(FIXTURE_NOW))));
    }
    if re(r"(?i)^featured$|^is_active$|^enabled$").is_match(field_name) {
        return Some(Value::Bool(rng.unit() > 0.5));
    }
    if re(r"(?i)(revenue|earnings|sales|spend|spent|cost|payout|mrr|arr)$").is_match(field_name) {
        return Some(json!(rng.dollars(500.0, 250000.0).unwrap_or(500.0)));
    }
    if re(r"(?i)^(total|num|count)[A-Z]|(posts|views|comments|claps|likes|followers|following|members|users|orders|visitors|sessions|clicks|impressions|downloads|subscribers|projects|tasks|messages|notifications|reviews|bookings|files|items|count)$").is_match(field_name) {
        return Some(json!(rng.integer(12, 8400).unwrap_or(12)));
    }
    if re(r"(?i)(streak|streakdays|activedays|windowdays|days|weeks|months)$").is_match(field_name)
    {
        return Some(json!(rng.integer(1, 30).unwrap_or(1)));
    }
    if re(r"(?i)words").is_match(field_name) {
        return Some(json!(rng.integer(800, 42000).unwrap_or(800)));
    }
    if re(r"(?i)(rate|percent|percentage|ratio|growth|change|completion|progress|score)$")
        .is_match(field_name)
    {
        return Some(json!(rng.integer(1, 98).unwrap_or(1)));
    }
    if re(r"(?i)^(avg|average|mean)|(_avg|average|readtime|duration)$").is_match(field_name) {
        return Some(json!(rng.integer(1, 60).unwrap_or(1)));
    }
    if re(r"(?i)^quantity$|^count$|^available$|^reserved$").is_match(field_name) {
        return Some(json!(rng.integer(0, 100).unwrap_or(0)));
    }
    if re(r"(?i)^rating$").is_match(field_name) {
        return Some(json!(rng.integer(3, 5).unwrap_or(4)));
    }
    if re(r"(?i)^month$").is_match(field_name) {
        return Some(json!(rng.integer(1, 12).unwrap_or(1)));
    }
    if re(r"(?i)^year$").is_match(field_name) {
        return Some(json!(2026));
    }
    if re(r"(?i)^total_sold$").is_match(field_name) {
        return Some(json!(rng.integer(10, 500).unwrap_or(10)));
    }
    if re(r"(?i)^page$").is_match(field_name) {
        return Some(json!(1));
    }
    if re(r"(?i)^limit$").is_match(field_name) {
        return Some(json!(20));
    }
    if re(r"(?i)^color$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, COLORS).to_owned()));
    }
    if re(r"(?i)^icon$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, ICONS).to_owned()));
    }
    if re(r"(?i)^sku$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, SKUS).to_owned()));
    }
    if re(r"(?i)^tags$").is_match(field_name) {
        let count = rng.integer(1, 3).unwrap_or(1) as usize;
        let tags = (0..count)
            .map(|_| Value::String(pick_str(rng, TAGS).to_owned()))
            .collect();
        return Some(Value::Array(tags));
    }
    if re(r"(?i)^line1$|^address_line_?1$|^street$").is_match(field_name) {
        let number = rng.integer(100, 9999).unwrap_or(100);
        return Some(Value::String(format!(
            "{number} {}",
            pick_str(rng, STREET_NAMES)
        )));
    }
    if re(r"(?i)^line2$|^address_line_?2$").is_match(field_name) {
        return Some(Value::String(if rng.unit() > 0.6 {
            format!("Apt {}", rng.integer(1, 400).unwrap_or(1))
        } else {
            String::new()
        }));
    }
    if re(r"(?i)^city$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, CITIES).to_owned()));
    }
    if re(r"(?i)^state$|^province$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, STATES).to_owned()));
    }
    if re(r"(?i)^postal_?code$|^zip_?code$|^zip$").is_match(field_name) {
        return Some(Value::String(
            rng.integer(10000, 99999).unwrap_or(10000).to_string(),
        ));
    }
    if re(r"(?i)^country$").is_match(field_name) {
        return Some(Value::String(pick_str(rng, COUNTRIES).to_owned()));
    }
    if re(r"(?i)^image$|^image_url$|^avatar$|^thumbnail$").is_match(field_name) {
        return Some(Value::String(format!(
            "https://picsum.photos/seed/{index}/400/400"
        )));
    }
    if re(r"(?i)^images$|^thumbnails$").is_match(field_name) {
        return Some(json!([format!(
            "https://picsum.photos/seed/{index}/400/400"
        )]));
    }
    if re(r"(?i)^url$|^link$").is_match(field_name) {
        return Some(Value::String(format!("https://example.com/item/{index}")));
    }
    if re(r"(?i)^account_number$").is_match(field_name) {
        return Some(Value::String(format!(
            "****{}",
            rng.integer(1000, 9999).unwrap_or(1000)
        )));
    }
    if re(r"(?i)^payment_method_id$").is_match(field_name) {
        let hex = rng.uuid().simple().to_string();
        return Some(Value::String(format!("pm_{}", &hex[..24])));
    }
    if re(r"(?i)^product_name$").is_match(field_name) {
        return Some(Value::String(format!(
            "{} {}",
            pick_str(rng, PRODUCT_ADJECTIVES),
            pick_str(rng, PRODUCT_NOUNS)
        )));
    }
    if re(r"(?i)^variants$").is_match(field_name) {
        return Some(json!([]));
    }
    None
}

/// Walk a serialized Zod schema definition and produce deterministic conformant JSON.
pub fn walk_schema(
    schema: &ZodSchemaDefinition,
    field_name: &str,
    rng: &mut FixtureRandom,
    index: usize,
) -> Value {
    match schema.schema_type.as_str() {
        "ZodObject" => {
            let mut out = Map::new();
            if let Some(shape) = &schema.shape {
                for (key, field_schema) in shape {
                    out.insert(key.clone(), walk_schema(field_schema, key, rng, index));
                }
            }
            Value::Object(out)
        }
        "ZodArray" => {
            let count = schema
                .constraints
                .as_ref()
                .and_then(|c| c.min)
                .map_or(2, |min| min.max(0.0) as usize);
            let fallback = ZodSchemaDefinition {
                schema_type: "ZodString".to_owned(),
                shape: None,
                enum_values: None,
                default_value: None,
                inner_type: None,
                element_type: None,
                constraints: None,
            };
            let element = schema.element_type.as_deref().unwrap_or(&fallback);
            Value::Array(
                (0..count)
                    .map(|i| walk_schema(element, field_name, rng, index + i))
                    .collect(),
            )
        }
        "ZodString" => {
            if let Some(Value::String(value)) = apply_semantic_rules(field_name, rng, index) {
                Value::String(value)
            } else {
                Value::String(format!("mock-{field_name}-{index}"))
            }
        }
        "ZodNumber" => {
            if let Some(Value::Number(value)) = apply_semantic_rules(field_name, rng, index) {
                return Value::Number(value);
            }
            let constraints = schema.constraints.as_ref();
            let mut min = constraints.and_then(|c| c.min).unwrap_or(0.0);
            let max = constraints.and_then(|c| c.max).unwrap_or(1000.0);
            if constraints.and_then(|c| c.positive).unwrap_or(false) && min <= 0.0 {
                min = 1.0;
            }
            let raw = rng.unit() * (max - min) + min;
            if constraints.and_then(|c| c.int).unwrap_or(false) {
                json!(raw.floor() as i64)
            } else {
                json!(round(raw * 100.0) / 100.0)
            }
        }
        "ZodBoolean" => Value::Bool(rng.unit() > 0.5),
        "ZodEnum" => {
            if let Some(values) = schema.enum_values.as_deref()
                && !values.is_empty()
            {
                let idx = (rng.unit() * values.len() as f64).floor() as usize;
                return Value::String(values[idx.min(values.len() - 1)].clone());
            }
            Value::String("unknown".to_owned())
        }
        "ZodOptional" | "ZodNullable" | "ZodUnion" => {
            schema.inner_type.as_deref().map_or(Value::Null, |inner| {
                walk_schema(inner, field_name, rng, index)
            })
        }
        "ZodDefault" => {
            if let Some(default) = &schema.default_value {
                default.clone()
            } else if let Some(inner) = schema.inner_type.as_deref() {
                walk_schema(inner, field_name, rng, index)
            } else {
                Value::Null
            }
        }
        "ZodLiteral" => schema.default_value.clone().unwrap_or(Value::Null),
        "ZodUnknown" | "ZodAny" => Value::Null,
        _ => apply_semantic_rules(field_name, rng, index)
            .unwrap_or_else(|| Value::String(format!("mock-{field_name}"))),
    }
}

/// Generate one deterministic record from a Zod schema, anchored to `FIXTURE_NOW`.
pub fn generate_record(
    schema: Option<&ZodSchemaDefinition>,
    rng: &mut FixtureRandom,
    index: usize,
) -> Value {
    let mut base = Map::new();
    base.insert("id".to_owned(), Value::String(rng.uuid().to_string()));
    base.insert(
        "created_at".to_owned(),
        Value::String(iso(rng.recent_date(90).unwrap_or(FIXTURE_NOW))),
    );
    base.insert("updated_at".to_owned(), Value::String(iso(FIXTURE_NOW)));
    if let Some(schema) = schema
        && schema.schema_type == "ZodObject"
        && let Some(shape) = &schema.shape
    {
        for (key, field_schema) in shape {
            base.insert(key.clone(), walk_schema(field_schema, key, rng, index));
        }
    }
    Value::Object(base)
}

/// Generate `count` deterministic records from a Zod schema using the app/path seed.
pub fn generate_records(
    schema: Option<&ZodSchemaDefinition>,
    count: usize,
    app_type: &str,
    path: &str,
    seed_override: Option<u32>,
) -> Vec<Value> {
    let mut rng = FixtureRandom::new(seed_override.unwrap_or_else(|| from_path(app_type, path)));
    (0..count)
        .map(|index| generate_record(schema, &mut rng, index))
        .collect()
}

/// Synthesize a single-object response from field names discovered by the handler scanner.
pub fn synthesize_single_object(fields: &[String], app_type: &str, path: &str) -> Value {
    let mut rng = FixtureRandom::new(from_path(app_type, path));
    let mut out = Map::new();
    for (index, field) in fields.iter().enumerate() {
        out.insert(
            field.clone(),
            generate_single_field_value(field, &mut rng, index),
        );
    }
    Value::Object(out)
}

fn generate_single_field_value(field: &str, rng: &mut FixtureRandom, index: usize) -> Value {
    if re(r"(?i)^(points|items|data|results|rows|recent|top|history|entries|list|series|breakdown|timeline|activity|feed|chart|buckets|labels|datasets|trend|trends|posts|orders|transactions|events|notifications|messages|members|users|categories|tags|reviews|sessions|logs)").is_match(field) {
        return generate_record_array(field, rng);
    }
    if let Some(semantic) = apply_semantic_rules(field, rng, index) {
        return semantic;
    }
    if re(r"(?i)(_id$|^id$)").is_match(field) {
        return Value::String(rng.uuid().to_string());
    }
    if re(r"(?i)(at$|date$|_date|timestamp)").is_match(field) {
        return Value::String(iso(rng.recent_date(90).unwrap_or(FIXTURE_NOW)));
    }
    if re(r"(?i)^(is|has|can|show|enable|enabled|allow|allowed)[A-Z]?|active$|visible$|verified$|public$").is_match(field) {
        return Value::Bool(rng.unit() > 0.5);
    }
    if re(r"(?i)(url$|link$|image$|avatar$|icon$|photo$)").is_match(field) {
        return Value::String(format!("https://picsum.photos/seed/{index}/400/400"));
    }
    if re(
        r"(?i)(name|title|label|slug|description|bio|message|summary|text|subject|note|headline)$",
    )
    .is_match(field)
    {
        return Value::String(format!("Sample {field}"));
    }
    if re(r"(?i)(theme|mode|status|state|type|tier|plan|role|level|visibility)$").is_match(field) {
        return Value::String("active".to_owned());
    }
    if re(r"(?i)(preferences|settings|config|metadata|^meta$|options|oauthdata|profile|address|location)$").is_match(field) {
        return json!({});
    }
    json!(rng.integer(1, 1200).unwrap_or(1))
}

fn generate_record_array(field: &str, rng: &mut FixtureRandom) -> Value {
    let is_chart = re(
        r"(?i)^(points|series|trend|trends|history|timeline|chart|chartData|graph|daily|weekly|monthly|overTime|byDay)",
    )
    .is_match(field);
    let count = if is_chart { 7 } else { 5 };
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        if is_chart {
            let v = rng.integer(20, 4000).unwrap_or(20);
            let day = 16 - (count - 1 - i) as u32;
            let d = Utc.with_ymd_and_hms(2026, 4, day, 0, 0, 0).unwrap();
            let date_str = d.to_rfc3339();
            out.push(json!({
                "date": &date_str[..10],
                "label": &date_str[5..10],
                "value": v,
                "views": v,
                "count": v,
                "amount": v,
                "total": v,
                "revenue": v,
            }));
        } else {
            let n = rng.integer(10, 9000).unwrap_or(10);
            out.push(json!({
                "id": rng.uuid().to_string(),
                "title": format!("Sample {field} {}", i + 1),
                "name": format!("Sample {field} {}", i + 1),
                "label": format!("Item {}", i + 1),
                "status": "published",
                "date": iso(rng.recent_date(90).unwrap_or(FIXTURE_NOW)),
                "createdAt": iso(rng.recent_date(90).unwrap_or(FIXTURE_NOW)),
                "views": n,
                "count": n,
                "value": n,
                "amount": n,
                "total": n,
            }));
        }
    }
    Value::Array(out)
}
