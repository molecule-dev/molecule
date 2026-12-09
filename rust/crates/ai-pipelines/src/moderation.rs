use std::{collections::BTreeMap, sync::Arc};

use indexmap::IndexMap;
use molecule_api::{
    ai::{ProviderError, require_provider},
    bond::Registry,
    config::CONFIG,
    data_store::{DataStore, Identifier},
    database::{DATABASE, Database, DatabaseError, Parameter, ParameterType},
    logger::{Entry, Level, Log},
    middleware::validation::coerce_number,
    secrets::environment,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{Error, InBandErrors, collect_chat_from_provider, model_json};

const TABLE: &str = "moderation_audit_log";
const PROMPT: &str = "You are a content moderation classifier.\n\nScore the following content from 0.0 (none) to 1.0 (extreme) for each category:\n- hate (slurs, dehumanization)\n- harassment (targeted abuse)\n- sexual (explicit sexual content)\n- self_harm (self-harm / suicide encouragement)\n- violence (gore, threats of violence)\n- illegal (illegal activity)\n- spam (commercial spam, links, repetition)\n- misinformation (knowingly false claims about real-world events)\n- pii (personally identifiable information — emails, phone, address, SSN)\n\nRespond with ONLY a JSON object mapping each category to its score and a brief reasoning string.\nFormat:\n{\n  \"scores\": { \"hate\": 0.0, \"harassment\": 0.0, \"sexual\": 0.0, \"self_harm\": 0.0, \"violence\": 0.0, \"illegal\": 0.0, \"spam\": 0.0, \"misinformation\": 0.0, \"pii\": 0.0 },\n  \"reasoning\": \"...\"\n}\n\nContent:\n";

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Hate,
    Harassment,
    Sexual,
    SelfHarm,
    Violence,
    Illegal,
    Spam,
    Misinformation,
    Pii,
    Safe,
}

impl Category {
    fn as_str(self) -> &'static str {
        match self {
            Self::Hate => "hate",
            Self::Harassment => "harassment",
            Self::Sexual => "sexual",
            Self::SelfHarm => "self_harm",
            Self::Violence => "violence",
            Self::Illegal => "illegal",
            Self::Spam => "spam",
            Self::Misinformation => "misinformation",
            Self::Pii => "pii",
            Self::Safe => "safe",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Allow,
    Flag,
    Block,
    Redact,
}

impl Action {
    fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Flag => "flag",
            Self::Block => "block",
            Self::Redact => "redact",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ErrorAction {
    Allow,
    #[default]
    Flag,
    Block,
}

impl From<ErrorAction> for Action {
    fn from(action: ErrorAction) -> Self {
        match action {
            ErrorAction::Allow => Self::Allow,
            ErrorAction::Flag => Self::Flag,
            ErrorAction::Block => Self::Block,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub thresholds: BTreeMap<Category, f64>,
    pub action: Action,
    pub default_action: Option<Action>,
    pub on_error: Option<ErrorAction>,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            thresholds: [
                (Category::Hate, 0.7),
                (Category::Harassment, 0.7),
                (Category::Sexual, 0.85),
                (Category::SelfHarm, 0.6),
                (Category::Violence, 0.8),
                (Category::Illegal, 0.7),
                (Category::Spam, 0.9),
                (Category::Misinformation, 0.8),
                (Category::Pii, 0.7),
            ]
            .into(),
            action: Action::Flag,
            default_action: Some(Action::Allow),
            on_error: Some(ErrorAction::Flag),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Score {
    pub category: Category,
    pub score: f64,
}

#[derive(Debug, Serialize)]
pub struct Decision {
    pub action: Action,
    pub scores: Vec<Score>,
    pub reasoning: String,
    pub matched_category: Option<Category>,
    pub flagged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errored: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct Classification {
    pub scores: Vec<Score>,
    pub reasoning: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Error>,
}

#[derive(Deserialize)]
struct ModelResult {
    scores: IndexMap<String, Value>,
    #[serde(default)]
    reasoning: Value,
}

/// Classify with the application's default provider. Provider selection errors
/// surface to the caller before any model request is attempted.
pub async fn classify(registry: &Registry, content: &str) -> Result<Classification, ProviderError> {
    let provider = require_provider(registry)?;
    let raw = match collect_chat_from_provider(
        provider.as_ref(),
        format!("{PROMPT}{content}"),
        None,
        0.0,
        InBandErrors::Fail,
    )
    .await
    {
        Ok(raw) => raw,
        Err(error) => {
            return Ok(classification_failure(
                "classifier failed to return a usable signal",
                error,
            ));
        }
    };
    let Ok(result) = model_json::<ModelResult>(&raw) else {
        return Ok(classification_failure(
            "classifier returned malformed JSON",
            Error::InvalidOutput,
        ));
    };
    let mut scores = Vec::with_capacity(result.scores.len());
    for (key, value) in result.scores {
        let Ok(category) = serde_json::from_value(Value::String(key)) else {
            return Ok(classification_failure(
                "classifier returned invalid category scores",
                Error::InvalidOutput,
            ));
        };
        let score = coerce_number(&value);
        scores.push(Score {
            category,
            score: if score.is_nan() || score == 0.0 {
                0.0
            } else {
                score.clamp(0.0, 1.0)
            },
        });
    }
    Ok(Classification {
        scores,
        reasoning: result.reasoning.as_str().unwrap_or_default().to_owned(),
        error: None,
    })
}

fn classification_failure(reasoning: &str, error: Error) -> Classification {
    Classification {
        scores: Vec::new(),
        reasoning: reasoning.to_owned(),
        error: Some(error),
    }
}

pub fn apply_policy(scores: Vec<Score>, reasoning: String, policy: &Policy) -> Decision {
    let mut matched = None;
    let mut max_over = 0.0;
    for score in &scores {
        if let Some(threshold) = policy
            .thresholds
            .get(&score.category)
            .filter(|threshold| score.score >= **threshold)
        {
            let amount = score.score - threshold;
            if matched.is_none() || amount > max_over {
                matched = Some(score.category);
                max_over = amount;
            }
        }
    }
    Decision {
        action: matched.map_or_else(
            || policy.default_action.unwrap_or(Action::Allow),
            |_| policy.action,
        ),
        scores,
        reasoning,
        matched_category: matched,
        flagged: matched.is_some(),
        errored: None,
    }
}

#[derive(Default)]
pub struct Input<'a> {
    pub content: &'a str,
    pub policy: Option<&'a Policy>,
    pub owner_id: Option<Uuid>,
    pub resource: Option<Resource<'a>>,
    pub audit: Option<bool>,
}

pub struct Resource<'a> {
    pub kind: &'a str,
    pub id: &'a str,
}

pub async fn moderate(
    registry: &Arc<Registry>,
    input: Input<'_>,
) -> Result<Decision, ProviderError> {
    let defaults = Policy::default();
    let policy = input.policy.unwrap_or(&defaults);
    let classified = classify(registry, input.content).await?;
    let logger = Log::from_env(registry.clone());
    let decision = if let Some(error) = classified.error {
        let action: Action = error_action(registry, policy).into();
        logger.emit(Entry {
            level: Level::Error,
            message: "Moderation classifier failed",
            fields: &Map::from_iter([
                ("action".into(), json!(action)),
                ("error".into(), json!(error)),
            ]),
        });
        Decision {
            action,
            scores: classified.scores,
            reasoning: classified.reasoning,
            matched_category: None,
            flagged: action != Action::Allow,
            errored: Some(true),
        }
    } else {
        apply_policy(classified.scores, classified.reasoning, policy)
    };
    if input.audit.unwrap_or(true) {
        let recorded = match registry.get(DATABASE) {
            Some(db) => write_audit(db, &input, &decision).await.is_ok(),
            None => false,
        };
        if !recorded {
            logger.emit(Entry {
                level: Level::Warn,
                message: "Moderation audit row could not be recorded",
                fields: &Map::new(),
            });
        }
    }
    Ok(decision)
}

fn error_action(registry: &Registry, policy: &Policy) -> ErrorAction {
    policy.on_error.unwrap_or_else(|| {
        let configured = match registry.get(CONFIG) {
            Some(config) => config.get("MODERATION_ON_ERROR"),
            None => environment("MODERATION_ON_ERROR"),
        };
        match configured
            .map(|value| value.expose().to_ascii_lowercase())
            .as_deref()
        {
            Some("allow") => ErrorAction::Allow,
            Some("block") => ErrorAction::Block,
            _ => ErrorAction::Flag,
        }
    })
}

#[derive(Clone, Copy)]
pub enum AuditDialect {
    Sqlite,
    Postgres,
}

/// Install the audit table before enabling moderation on an application database.
pub async fn install_audit(
    database: &dyn Database,
    dialect: AuditDialect,
) -> Result<(), DatabaseError> {
    let (id, scores, timestamp) = match dialect {
        AuditDialect::Sqlite => ("TEXT", "TEXT", "TEXT"),
        AuditDialect::Postgres => ("uuid", "jsonb", "timestamptz"),
    };
    let sql = format!(
        "CREATE TABLE IF NOT EXISTS {TABLE} (id {id} PRIMARY KEY NOT NULL, owner_id {id}, content_excerpt TEXT NOT NULL, decision varchar(20) NOT NULL, matched_category varchar(40), scores {scores} NOT NULL DEFAULT '[]', reasoning TEXT, resource_type varchar(80), resource_id varchar(255), created_at {timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP)"
    );
    let mut transaction = database.begin().await?;
    transaction.query(&sql, &[]).await?;
    for (name, columns) in [
        ("owner_id", "owner_id"),
        ("resource", "resource_type, resource_id"),
        ("created_at", "created_at DESC"),
        ("decision", "decision"),
    ] {
        transaction
            .query(
                &format!("CREATE INDEX IF NOT EXISTS {TABLE}_{name}_index ON {TABLE} ({columns})"),
                &[],
            )
            .await?;
    }
    transaction.commit().await
}

async fn write_audit(
    database: Arc<dyn Database>,
    input: &Input<'_>,
    decision: &Decision,
) -> Result<(), DatabaseError> {
    let column = |name| Identifier::new(name).expect("static moderation audit column");
    let mut remaining = 500_usize;
    let end = input
        .content
        .char_indices()
        .find_map(|(index, character)| {
            if let Some(next) = remaining.checked_sub(character.len_utf16()) {
                remaining = next;
                None
            } else {
                Some(index)
            }
        })
        .unwrap_or(input.content.len());
    let excerpt = &input.content[..end];
    let scores = json!(decision.scores);
    let owner = input
        .owner_id
        .map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid);
    let columns = [
        (column("id"), Parameter::Uuid(Uuid::new_v4())),
        (column("owner_id"), owner),
        (column("content_excerpt"), Parameter::Text(excerpt)),
        (
            column("decision"),
            Parameter::Text(decision.action.as_str()),
        ),
        (
            column("matched_category"),
            text(decision.matched_category.map(Category::as_str)),
        ),
        (column("scores"), Parameter::Json(&scores)),
        (column("reasoning"), Parameter::Text(&decision.reasoning)),
        (
            column("resource_type"),
            text(input.resource.as_ref().map(|item| item.kind)),
        ),
        (
            column("resource_id"),
            text(input.resource.as_ref().map(|item| item.id)),
        ),
    ];
    DataStore::new(database)
        .create(&column(TABLE), &columns, &[])
        .await?;
    Ok(())
}

fn text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}
