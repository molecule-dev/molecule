//! RxNav catalog normalization for the public National Library of Medicine API.

use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{
    drug_database::{
        DrugDatabase, DrugDatabaseError, DrugDetail, DrugId, DrugIngredient, DrugInteraction,
        DrugMatch, Severity,
    },
    http::HttpError,
    middleware::validation::trim_coercion_whitespace,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use reqwest::{Method, RequestBuilder, Url};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

const DEFAULT_ENDPOINT: &str = "https://rxnav.nlm.nih.gov/REST";
const SOURCE: &str = "rxnorm";
const GENERIC: &[&str] = &["IN", "PIN", "MIN", "SCD", "SCDC", "SCDF", "SCDG"];
const BRANDED: &[&str] = &["BN", "SBD", "SBDC", "SBDF", "SBDG"];

pub struct Config {
    pub endpoint: String,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_ENDPOINT.into(),
            timeout: Duration::from_secs(10),
        }
    }
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            endpoint: std::env::var("RXNORM_BASE_URL")
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| DEFAULT_ENDPOINT.into()),
            ..Self::default()
        }
    }
}

pub struct RxNorm {
    http: ServiceClient,
}

impl RxNorm {
    pub fn new(config: Config) -> Result<Self, DrugDatabaseError> {
        let endpoint = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self {
            http: ServiceClient::new(endpoint.as_str(), None, config.timeout)?,
        })
    }

    fn request(&self, path: &[&str]) -> Result<RequestBuilder, DrugDatabaseError> {
        Ok(self.http.request(Method::GET, path)?)
    }

    async fn concept<T: DeserializeOwned>(
        &self,
        id: &DrugId,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<T, DrugDatabaseError> {
        let id = validated(id)?;
        fetch(self.request(&["rxcui", id, path])?.query(query)).await
    }
}

#[async_trait]
impl DrugDatabase for RxNorm {
    async fn search_drug(&self, query: &str) -> Result<Vec<DrugMatch>, DrugDatabaseError> {
        if trim_coercion_whitespace(query).is_empty() {
            return Ok(Vec::new());
        }
        if query.len() > 1024 {
            return Err(DrugDatabaseError::InvalidQuery);
        }
        let response: Drugs =
            fetch(self.request(&["drugs.json"])?.query(&[("name", query)])).await?;
        Ok(response.drug_group.map_or_else(Vec::new, |group| {
            group
                .concept_group
                .into_iter()
                .flatten()
                .flat_map(|group| group.concept_properties.into_iter().flatten())
                .filter_map(Concept::into_match)
                .collect()
        }))
    }

    async fn get_drug(&self, id: &DrugId) -> Result<Option<DrugDetail>, DrugDatabaseError> {
        let response: Properties = self.concept(id, "properties.json", &[]).await?;
        let Some(mut matched) = response.properties.and_then(Concept::into_match) else {
            return Ok(None);
        };
        let related = self
            .concept::<Related>(id, "related.json", &[("tty", "IN SBD SCD DF BN")])
            .await
            .ok()
            .and_then(|response| response.related_group)
            .unwrap_or_default();
        if matched.generic_name.is_none() {
            matched.generic_name = related.first_name(&["IN", "PIN", "MIN", "SCD"]);
        }
        if matched.brand_name.is_none() {
            matched.brand_name = related.first_name(&["BN", "SBD"]);
        }
        let dosage_forms = related
            .records(&["DF"])
            .filter_map(|concept| nonempty(&concept.name).map(str::to_owned))
            .collect();
        let ingredients = related
            .records(&["IN", "PIN", "MIN"])
            .filter_map(|concept| {
                Some(DrugIngredient {
                    id: nonempty(&concept.rxcui).map(DrugId::from),
                    name: nonempty(&concept.name)?.to_owned(),
                    strength: None,
                })
            })
            .collect();
        Ok(Some(DrugDetail {
            matched,
            dosage_forms,
            ingredients,
        }))
    }

    async fn check_interactions(
        &self,
        ids: &[DrugId],
    ) -> Result<Vec<DrugInteraction>, DrugDatabaseError> {
        if ids.len() < 2 {
            return Ok(Vec::new());
        }
        if ids.len() > 100 {
            return Err(DrugDatabaseError::InvalidQuery);
        }
        let ids = ids
            .iter()
            .map(validated)
            .collect::<Result<Vec<_>, _>>()?
            .join(" ");
        let result = fetch::<Interactions>(
            self.request(&["interaction", "list.json"])?
                .query(&[("rxcuis", &ids)]),
        )
        .await;
        match result {
            Ok(result) => Ok(result.into_records()),
            Err(DrugDatabaseError::Http(HttpError::Rejected(404 | 410 | 503))) => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    async fn get_ndcs(&self, id: &DrugId) -> Result<Vec<String>, DrugDatabaseError> {
        let response: Ndcs = self.concept(id, "ndcs.json", &[]).await?;
        Ok(response
            .ndc_group
            .and_then(|group| group.ndc_list)
            .and_then(|list| list.ndc)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|value| match value {
                Value::String(code) if !code.is_empty() => Some(code),
                _ => None,
            })
            .collect())
    }
}

async fn fetch<T: DeserializeOwned>(request: RequestBuilder) -> Result<T, DrugDatabaseError> {
    Ok(json(accepted(send(request).await?)?).await?)
}

fn validated(id: &DrugId) -> Result<&str, DrugDatabaseError> {
    let value = id.as_str();
    if value.is_empty() || value.len() > 16 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(DrugDatabaseError::InvalidIdentifier);
    }
    Ok(value)
}

fn nonempty(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|value| !value.is_empty())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Drugs {
    drug_group: Option<Group>,
}

#[derive(Deserialize)]
struct Properties {
    properties: Option<Concept>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Related {
    related_group: Option<Group>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Group {
    concept_group: Option<Vec<ConceptGroup>>,
}

impl Group {
    fn records<'a>(&'a self, types: &'a [&str]) -> impl Iterator<Item = &'a Concept> + 'a {
        self.concept_group
            .iter()
            .flatten()
            .filter(move |group| nonempty(&group.tty).is_some_and(|tty| types.contains(&tty)))
            .flat_map(|group| group.concept_properties.iter().flatten())
    }

    fn first_name(&self, types: &[&str]) -> Option<String> {
        self.records(types)
            .next()
            .and_then(|concept| nonempty(&concept.name))
            .map(str::to_owned)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConceptGroup {
    tty: Option<String>,
    concept_properties: Option<Vec<Concept>>,
}

#[derive(Deserialize)]
struct Concept {
    rxcui: Option<String>,
    name: Option<String>,
    tty: Option<String>,
}

impl Concept {
    fn into_match(self) -> Option<DrugMatch> {
        let id = DrugId(self.rxcui.filter(|value| !value.is_empty())?);
        let name = self.name.unwrap_or_default();
        let tty = self.tty.as_deref().unwrap_or_default();
        let generic_name = (GENERIC.contains(&tty) && !name.is_empty()).then(|| name.clone());
        let brand_name = (BRANDED.contains(&tty) && !name.is_empty()).then(|| name.clone());
        Some(DrugMatch {
            id,
            name,
            generic_name,
            brand_name,
            source: SOURCE.into(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ndcs {
    ndc_group: Option<NdcGroup>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NdcGroup {
    ndc_list: Option<NdcList>,
}

#[derive(Deserialize)]
struct NdcList {
    ndc: Option<Vec<Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Interactions {
    full_interaction_type_group: Option<Vec<InteractionGroup>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InteractionGroup {
    source_name: Option<String>,
    full_interaction_type: Option<Vec<InteractionEntry>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InteractionEntry {
    min_concept: Option<Vec<Concept>>,
    interaction_pair: Option<Vec<InteractionPair>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InteractionPair {
    description: Option<String>,
    severity: Option<String>,
    interaction_concept: Option<Vec<InteractionConcept>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InteractionConcept {
    min_concept_item: Option<Concept>,
}

impl Interactions {
    fn into_records(self) -> Vec<DrugInteraction> {
        let mut records = Vec::new();
        for group in self.full_interaction_type_group.into_iter().flatten() {
            let sources = nonempty(&group.source_name)
                .map(str::to_owned)
                .into_iter()
                .collect::<Vec<_>>();
            for entry in group.full_interaction_type.into_iter().flatten() {
                let involved = entry
                    .min_concept
                    .into_iter()
                    .flatten()
                    .filter_map(concept_id)
                    .collect::<Vec<_>>();
                for pair in entry.interaction_pair.into_iter().flatten() {
                    let mut ids = pair
                        .interaction_concept
                        .into_iter()
                        .flatten()
                        .filter_map(|concept| concept.min_concept_item)
                        .filter_map(concept_id)
                        .collect::<Vec<_>>();
                    if ids.len() < 2 {
                        ids.clone_from(&involved);
                    }
                    if ids.len() < 2 {
                        continue;
                    }
                    records.push(DrugInteraction {
                        drug_ids: ids,
                        severity: severity(pair.severity.as_deref()),
                        description: pair.description.unwrap_or_default(),
                        sources: sources.clone(),
                    });
                }
            }
        }
        records
    }
}

fn concept_id(concept: Concept) -> Option<DrugId> {
    concept.rxcui.filter(|value| !value.is_empty()).map(DrugId)
}

fn severity(value: Option<&str>) -> Severity {
    match trim_coercion_whitespace(value.unwrap_or_default())
        .to_ascii_lowercase()
        .as_str()
    {
        "high" | "severe" | "contraindicated" => Severity::High,
        "moderate" | "medium" => Severity::Moderate,
        "low" | "minor" => Severity::Low,
        _ => Severity::Unknown,
    }
}
