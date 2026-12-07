//! Open Food Facts search and product nutrition provider.

use std::{
    collections::HashMap,
    time::{Duration, SystemTime},
};

use async_trait::async_trait;
use http::{
    Method, StatusCode,
    header::{ACCEPT, RETRY_AFTER, USER_AGENT},
};
use molecule_api::{
    http::HttpError,
    nutrition::{
        FoodNutrition, NutritionDatabase, NutritionError, NutritionFacts, Result, SearchOptions,
        ServingNutrition, ServingSize, Unit,
    },
};
use molecule_api_http::{ServiceClient, accepted, json, send};
use reqwest::RequestBuilder;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

pub const RATE_LIMITED: &str = "RATE_LIMITED";

const FIELDS: &str = concat!(
    "code,_id,product_name,product_name_en,brands,image_front_url,image_url,",
    "ingredients_text,ingredients_text_en,serving_size,serving_quantity,",
    "product_quantity_unit,quantity,nutriments",
);

pub struct Options {
    pub endpoint: String,
    pub user_agent: String,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            endpoint: "https://world.openfoodfacts.org".to_owned(),
            user_agent: "OpenFoodFactsClient/1.0".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

impl Options {
    pub fn from_environment() -> Self {
        let mut options = Self::default();
        if let Ok(endpoint) = std::env::var("OPEN_FOOD_FACTS_BASE_URL") {
            options.endpoint = endpoint;
        }
        if let Ok(user_agent) = std::env::var("OPEN_FOOD_FACTS_USER_AGENT") {
            options.user_agent = user_agent;
        }
        options
    }
}

pub struct OpenFoodFacts {
    http: ServiceClient,
}

impl OpenFoodFacts {
    pub fn new(options: Options) -> Result<Self> {
        Ok(Self {
            http: ServiceClient::new(
                &options.endpoint,
                Some((USER_AGENT, options.user_agent)),
                options.timeout,
            )?,
        })
    }

    async fn get<T: DeserializeOwned>(&self, request: RequestBuilder) -> Result<T> {
        let response = send(request.header(ACCEPT, "application/json")).await?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            let retry_after_seconds = response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|header| header.to_str().ok())
                .and_then(|value| retry_after(value, SystemTime::now()));
            return Err(NutritionError::RateLimited {
                retry_after_seconds,
            });
        }
        Ok(json(accepted(response)?).await?)
    }
}

#[async_trait]
impl NutritionDatabase for OpenFoodFacts {
    async fn search_food(&self, query: &str, options: SearchOptions) -> Result<Vec<FoodNutrition>> {
        let limit = options.limit.map_or(20, |limit| limit.get()).to_string();
        let page = options.page.map_or(1, |page| page.get()).to_string();
        let request = self
            .http
            .request(Method::GET, &["cgi", "search.pl"])?
            .query(&[
                ("search_terms", query),
                ("json", "1"),
                ("page_size", limit.as_str()),
                ("page", page.as_str()),
                ("fields", FIELDS),
            ]);
        let result: SearchResponse = self.get(request).await?;
        Ok(result
            .products
            .unwrap_or_default()
            .into_iter()
            .map(Product::normalize)
            .collect())
    }

    async fn get_food_by_barcode(&self, barcode: &str) -> Result<Option<FoodNutrition>> {
        if barcode.is_empty() {
            return Err(HttpError::InvalidRequest.into());
        }
        let product = format!("{barcode}.json");
        let request = self
            .http
            .request(Method::GET, &["api", "v2", "product", &product])?;
        let result: LookupResponse = self.get(request).await?;
        Ok(result
            .product
            .filter(|_| result.status == 1)
            .map(Product::normalize))
    }

    async fn get_food(&self, id: &str) -> Result<Option<FoodNutrition>> {
        self.get_food_by_barcode(id).await
    }
}

#[derive(Deserialize)]
struct LookupResponse {
    status: u8,
    product: Option<Product>,
}

#[derive(Deserialize)]
struct SearchResponse {
    products: Option<Vec<Product>>,
}

#[derive(Deserialize)]
struct Product {
    code: Option<String>,
    #[serde(rename = "_id")]
    id: Option<String>,
    product_name: Option<String>,
    product_name_en: Option<String>,
    brands: Option<String>,
    image_front_url: Option<String>,
    image_url: Option<String>,
    ingredients_text: Option<String>,
    ingredients_text_en: Option<String>,
    serving_size: Option<String>,
    serving_quantity: Option<Value>,
    product_quantity_unit: Option<String>,
    quantity: Option<String>,
    nutriments: Option<HashMap<String, Value>>,
}

fn text_preference(generic: Option<String>, english: Option<String>) -> String {
    generic
        .filter(|value| !value.trim().is_empty())
        .or_else(|| english.filter(|value| !value.trim().is_empty()))
        .unwrap_or_default()
}

fn nutrient_number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| {
            let raw = value.as_str()?.trim();
            if raw.is_empty() {
                Some(0.0)
            } else {
                raw.parse().ok()
            }
        })
        .filter(|number| number.is_finite())
}

impl Product {
    fn normalize(self) -> FoodNutrition {
        let unit = self.reference_unit();
        let nutriments = self.nutriments.unwrap_or_default();
        let per_serving = self
            .serving_quantity
            .as_ref()
            .and_then(nutrient_number)
            .filter(|quantity| *quantity > 0.0)
            .and_then(|quantity| {
                let nutrition = facts(&nutriments, "serving", quantity, unit);
                [
                    nutrition.calories,
                    nutrition.protein,
                    nutrition.fat,
                    nutrition.saturated_fat,
                    nutrition.carbs,
                    nutrition.sugar,
                    nutrition.fiber,
                    nutrition.sodium,
                ]
                .iter()
                .any(Option::is_some)
                .then(|| ServingNutrition {
                    nutrition,
                    serving: ServingSize {
                        quantity,
                        unit,
                        label: self
                            .serving_size
                            .as_deref()
                            .unwrap_or_default()
                            .trim()
                            .to_owned(),
                    },
                })
            });
        FoodNutrition {
            id: self.code.clone().or(self.id).unwrap_or_default(),
            name: text_preference(self.product_name, self.product_name_en),
            brand: self
                .brands
                .as_deref()
                .and_then(|brands| brands.split(',').next())
                .map(str::trim)
                .filter(|brand| !brand.is_empty())
                .map(str::to_owned),
            barcode: self.code.filter(|code| !code.is_empty()),
            nutrition: facts(&nutriments, "100g", 100.0, unit),
            per_serving,
            image_url: self
                .image_front_url
                .filter(|image| !image.is_empty())
                .or_else(|| self.image_url.filter(|image| !image.is_empty())),
            ingredients_text: text_preference(self.ingredients_text, self.ingredients_text_en),
            source: "open-food-facts".to_owned(),
        }
    }

    fn reference_unit(&self) -> Unit {
        let unit = self.product_quantity_unit.as_deref().unwrap_or_default();
        if unit.eq_ignore_ascii_case("ml") || unit.eq_ignore_ascii_case("l") {
            return Unit::Ml;
        }
        let quantity = self
            .quantity
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if quantity
            .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
            .any(|part| matches!(part, "ml" | "cl" | "dl" | "l" | "liter" | "litre"))
        {
            Unit::Ml
        } else {
            Unit::G
        }
    }
}

fn facts(
    nutriments: &HashMap<String, Value>,
    suffix: &str,
    quantity: f64,
    unit: Unit,
) -> NutritionFacts {
    let number = |name| {
        nutriments
            .get(&format!("{name}_{suffix}"))
            .and_then(nutrient_number)
    };
    let sodium = number("sodium")
        .or_else(|| number("salt").map(|salt| salt / 2.5))
        .map(|sodium| sodium * 1000.0)
        .filter(|sodium| sodium.is_finite());
    NutritionFacts {
        reference_quantity: quantity,
        reference_unit: unit,
        calories: number("energy-kcal"),
        protein: number("proteins"),
        fat: number("fat"),
        saturated_fat: number("saturated-fat"),
        carbs: number("carbohydrates"),
        sugar: number("sugars"),
        fiber: number("fiber"),
        sodium,
    }
}

fn retry_after(value: &str, now: SystemTime) -> Option<u64> {
    let value = value.trim();
    if let Ok(seconds) = value.parse::<f64>() {
        if seconds.is_finite() && (0.0..u64::MAX as f64).contains(&seconds) {
            return Some(seconds.floor() as u64);
        }
    }
    let date = httpdate::parse_http_date(value).ok()?;
    let wait = date.duration_since(now).unwrap_or_default();
    Some(wait.as_secs() + u64::from(wait.subsec_nanos() > 0))
}
