use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    database::{Database, Parameter},
    i18n::{I18N, TranslateOptions, Translator, Values},
    workflow::{
        Config, Data, Definition, HandlerKind, WorkflowClient, WorkflowError, WorkflowProvider,
        get_provider, has_provider, set_provider,
    },
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_workflow_database::{
    Action, Context, DatabaseWorkflows, Dialect, Guard, Handlers,
};
use serde_json::{Value, json};
use uuid::Uuid;

#[test]
fn workflow_configuration_preserves_provider_specific_options() {
    let value = json!({"tablePrefix":"rust_wf_", "timeout": 123});
    let config: Config = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(config.table_prefix.as_deref(), Some("rust_wf_"));
    assert_eq!(config.provider_options["timeout"], 123);
    assert_eq!(serde_json::to_value(config).unwrap(), value);
}

struct WorkflowTranslations;

impl Translator for WorkflowTranslations {
    fn translate(
        &self,
        key: &str,
        _values: Option<&Values>,
        options: TranslateOptions<'_>,
    ) -> String {
        assert_eq!(key, "workflow.error.noProvider");
        assert_eq!(
            options.default_value,
            Some(
                "Workflow provider not configured. Bond one first using bond('workflow', provider)."
            )
        );
        "Configurez un fournisseur de flux de travail.".to_owned()
    }
}

#[tokio::test]
async fn sqlite_workflow_contract() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, Dialect::Sqlite, "rust-workflow-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to an isolated rust-prefixed database"]
async fn postgres_workflow_contract() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated workflow database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&endpoint, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-workflow-{}", Uuid::new_v4().simple());
    let outcome = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &prefix).await }).await
    };
    database
        .query(
            "DELETE FROM workflows WHERE name = $1",
            &[Parameter::Text(&prefix)],
        )
        .await
        .unwrap();
    outcome.unwrap();
}

#[tokio::test]
async fn sqlite_event_failure_rolls_back_state_and_history() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let handlers = Arc::new(Handlers::default());
    register_handlers(&handlers);
    let provider = DatabaseWorkflows::open(database.clone(), Dialect::Sqlite, handlers.clone())
        .await
        .unwrap();
    let workflow = provider
        .create_workflow(definition("rust-workflow-rollback"))
        .await
        .unwrap();
    let instance = provider
        .start_instance(workflow.id, object(json!({"allow":true})))
        .await
        .unwrap();
    handlers.register_hook("enter", Arc::new(Append("enter")));
    handlers.register_action("advance", Arc::new(Append("advance")));
    database
        .query(
            r#"CREATE TRIGGER "rust-reject-event" BEFORE INSERT ON workflow_events
        BEGIN SELECT RAISE(ABORT, 'synthetic event write failure'); END"#,
            &[],
        )
        .await
        .unwrap();
    assert!(matches!(
        provider.transition(instance.id, "advance", None).await,
        Err(WorkflowError::Database(_))
    ));
    assert_eq!(
        provider.get_instance(instance.id).await.unwrap(),
        Some(instance.clone())
    );
    assert!(provider.get_history(instance.id).await.unwrap().is_empty());
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, name: &str) {
    let registry = Registry::default();
    let api = WorkflowClient::new(&registry);
    assert!(!has_provider(&registry));
    assert!(!api.has_provider());
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["workflow"]);
    let missing_provider = api.list_workflows().await.unwrap_err();
    assert_eq!(missing_provider.key(), "workflow.error.noProvider");
    assert!(std::error::Error::source(&missing_provider).is_some());
    assert!(matches!(
        get_provider(&registry),
        Err(WorkflowError::MissingProvider)
    ));
    registry.bond(I18N, Arc::new(WorkflowTranslations));
    assert_eq!(
        api.get_workflow(Uuid::new_v4())
            .await
            .unwrap_err()
            .to_string(),
        "Configurez un fournisseur de flux de travail."
    );
    let handlers = Arc::new(Handlers::default());
    let provider = Arc::new(
        DatabaseWorkflows::open(database.clone(), dialect, handlers.clone())
            .await
            .unwrap(),
    );
    set_provider(&registry, provider.clone());
    assert!(api.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert_eq!(api.provider().unwrap().name(), "database");
    assert!(!WorkflowClient::new(&Registry::default()).has_provider());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(api.set_provider(provider).is_err());

    let missing = Uuid::new_v4();
    assert!(api.get_workflow(missing).await.unwrap().is_none());
    assert!(api.get_instance(missing).await.unwrap().is_none());
    assert!(api.get_history(missing).await.unwrap().is_empty());
    assert!(
        matches!(api.get_state(missing).await, Err(WorkflowError::InstanceNotFound(id)) if id == missing)
    );
    assert!(
        matches!(api.start_instance(missing, None).await, Err(WorkflowError::WorkflowNotFound(id)) if id == missing)
    );
    let workflow = api.create_workflow(definition(name)).await.unwrap();
    assert_eq!(
        api.get_workflow(workflow.id).await.unwrap(),
        Some(workflow.clone())
    );
    assert!(api.list_workflows().await.unwrap().contains(&workflow));
    assert_eq!(
        serde_json::to_value(&workflow).unwrap()["initialState"],
        "ready"
    );
    let empty = api.start_instance(workflow.id, None).await.unwrap();
    assert!(empty.data.is_empty());
    assert_eq!(api.get_instance(empty.id).await.unwrap(), Some(empty));
    let initial = api
        .start_instance(workflow.id, Some(object(json!({"allow":false,"seed":1}))))
        .await
        .unwrap();
    assert_eq!(initial.state, "ready");
    assert_eq!(api.get_state(initial.id).await.unwrap(), "ready");
    assert_eq!(
        api.get_available_actions(initial.id).await.unwrap(),
        ["advance"]
    );

    let error = api
        .transition(initial.id, "unknown", None)
        .await
        .unwrap_err();
    assert_eq!(error.key(), "workflow.error.invalidAction");
    assert!(matches!(
        api.transition(initial.id, "advance", None).await,
        Err(WorkflowError::HandlerNotRegistered {
            kind: HandlerKind::Guard,
            ..
        })
    ));
    let guard_runs = register_handlers(&handlers);
    let error = api
        .transition(initial.id, "advance", None)
        .await
        .unwrap_err();
    assert!(
        matches!(error, WorkflowError::GuardRejected { instance, .. } if instance == initial.id)
    );
    assert_eq!(error.key(), "workflow.error.guardRejected");
    assert_eq!(guard_runs.load(Ordering::SeqCst), 1);
    let exit_runs = Arc::new(AtomicUsize::new(0));
    handlers.register_hook(
        "exit",
        Arc::new(Counted {
            calls: exit_runs.clone(),
            append: "exit",
        }),
    );
    handlers.register_action("advance", Arc::new(Append("advance")));
    assert!(
        handlers.has_action("advance")
            && handlers.has_guard("admitted")
            && handlers.has_hook("exit")
    );
    let patch = object(json!({"allow":true,"custom":"value"}));
    assert!(matches!(
        api.transition(initial.id, "advance", Some(patch.clone())).await,
        Err(WorkflowError::HandlerNotRegistered { kind: HandlerKind::Enter, key }) if key == "enter"
    ));
    assert_eq!(exit_runs.load(Ordering::SeqCst), 0);
    assert_eq!(
        api.get_instance(initial.id).await.unwrap(),
        Some(initial.clone())
    );
    assert!(api.get_history(initial.id).await.unwrap().is_empty());

    handlers.register_hook("enter", Arc::new(Fail));
    assert!(matches!(
        api.transition(initial.id, "advance", Some(patch.clone()))
            .await,
        Err(WorkflowError::HandlerFailed)
    ));
    assert_eq!(
        api.get_instance(initial.id).await.unwrap(),
        Some(initial.clone())
    );
    assert!(api.get_history(initial.id).await.unwrap().is_empty());
    handlers.register_hook("enter", Arc::new(Append("enter")));
    exit_runs.store(0, Ordering::SeqCst);

    let second = DatabaseWorkflows::open(database, dialect, handlers.clone())
        .await
        .unwrap();
    let (left, right) = tokio::join!(
        api.transition(initial.id, "advance", Some(patch.clone())),
        second.transition(initial.id, "advance", Some(patch.clone())),
    );
    let advanced = match (left, right) {
        (Ok(advanced), Err(WorkflowError::InvalidAction { .. }))
        | (Err(WorkflowError::InvalidAction { .. }), Ok(advanced)) => advanced,
        other => {
            panic!("expected one committed transition and one rejected action, received {other:?}")
        }
    };
    assert_eq!(exit_runs.load(Ordering::SeqCst), 1);
    assert_eq!(advanced.state, "review");
    assert_eq!(
        advanced.data,
        object(json!({
            "allow":true, "seed":1, "custom":"value", "steps":["exit","advance","enter"]
        }))
    );
    assert!(advanced.updated_at > initial.updated_at);
    assert_eq!(
        api.get_available_actions(initial.id).await.unwrap(),
        ["finish"]
    );
    let finished = api.transition(initial.id, "finish", None).await.unwrap();
    assert_eq!(finished.state, "done");
    assert!(
        api.get_available_actions(initial.id)
            .await
            .unwrap()
            .is_empty()
    );
    let events = second.get_history(initial.id).await.unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].action, "advance");
    assert_eq!(events[0].from_state, "ready");
    assert_eq!(events[0].to_state, "review");
    assert_eq!(events[0].data, Some(patch));
    assert!(events[0].created_at < events[1].created_at);
    assert_eq!(events[1].to_state, "done");
    assert!(
        serde_json::to_value(&events[1])
            .unwrap()
            .get("data")
            .is_none()
    );
    handlers.clear();
    assert!(
        !handlers.has_guard("admitted")
            && !handlers.has_action("advance")
            && !handlers.has_hook("enter")
    );
}

fn definition(name: &str) -> Definition {
    serde_json::from_value(json!({
        "name":name, "initialState":"ready", "states":{
            "ready":{"onExit":"exit","transitions":{"advance":{"target":"review","guard":"admitted","action":"advance"}}},
            "review":{"onEnter":"enter","transitions":{"finish":{"target":"done"}}},
            "done":{"final":true,"transitions":{}},
        }
    })).unwrap()
}

fn object(value: Value) -> Data {
    serde_json::from_value(value).unwrap()
}

fn register_handlers(handlers: &Handlers) -> Arc<AtomicUsize> {
    let calls = Arc::new(AtomicUsize::new(0));
    handlers.register_guard("admitted", Arc::new(Admission(calls.clone())));
    handlers.register_hook("exit", Arc::new(Append("exit")));
    calls
}

struct Admission(Arc<AtomicUsize>);

#[async_trait]
impl Guard for Admission {
    async fn allows(&self, context: &Context<'_>) -> Result<bool, WorkflowError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        assert!(!context.instance_id.is_nil());
        assert_eq!(context.workflow_id, context.workflow.id);
        assert_eq!(context.action, "advance");
        assert_eq!(context.from_state, "ready");
        assert_eq!(context.to_state, "review");
        Ok(context.data["allow"] == true)
    }
}

struct Append(&'static str);

#[async_trait]
impl Action for Append {
    async fn run(&self, context: &mut Context<'_>) -> Result<(), WorkflowError> {
        context
            .data
            .entry("steps")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .unwrap()
            .push(json!(self.0));
        Ok(())
    }
}

struct Counted {
    calls: Arc<AtomicUsize>,
    append: &'static str,
}

#[async_trait]
impl Action for Counted {
    async fn run(&self, context: &mut Context<'_>) -> Result<(), WorkflowError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Append(self.append).run(context).await
    }
}

struct Fail;

#[async_trait]
impl Action for Fail {
    async fn run(&self, _context: &mut Context<'_>) -> Result<(), WorkflowError> {
        Err(WorkflowError::HandlerFailed)
    }
}
