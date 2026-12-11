//! Persistent workflows with application-registered guards and ordered transition hooks.

mod handlers;
mod rows;

use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{
        Database, DatabaseError, Parameter, ParameterType, SqlDialect, Transaction,
        migration::{CREATED_AT, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
        with_transaction,
    },
    workflow::{Data, Definition, Event, Instance, Workflow, WorkflowError, WorkflowProvider},
};
use serde_json::Value;
use uuid::Uuid;

pub use handlers::{Action, Context, Guard, Handlers};

const WORKFLOWS: &str = "workflows";
const INSTANCES: &str = "workflow_instances";
const EVENTS: &str = "workflow_events";
const SCHEMA: [&str; 7] = [
    r#"CREATE TABLE IF NOT EXISTS workflows (
        id UUID PRIMARY KEY NOT NULL, name TEXT NOT NULL, "initialState" TEXT NOT NULL,
        states JSONB NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_workflows_name ON workflows (name)"#,
    r#"CREATE TABLE IF NOT EXISTS workflow_instances (
        id UUID PRIMARY KEY NOT NULL, "workflowId" UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        state TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}',
        "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS "idx_workflow_instances_workflowId" ON workflow_instances ("workflowId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_workflow_instances_state ON workflow_instances (state)"#,
    r#"CREATE TABLE IF NOT EXISTS workflow_events (
        id UUID PRIMARY KEY NOT NULL, "instanceId" UUID NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
        action TEXT NOT NULL, "fromState" TEXT NOT NULL, "toState" TEXT NOT NULL,
        data JSONB, "createdAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS "idx_workflow_events_instanceId" ON workflow_events ("instanceId")"#,
];

#[derive(Clone, Copy)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

pub struct DatabaseWorkflows {
    database: Arc<dyn Database>,
    dialect: Dialect,
    handlers: Arc<Handlers>,
}

impl DatabaseWorkflows {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
        handlers: Arc<Handlers>,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema(WORKFLOWS).await?;
        for statement in SCHEMA {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[
                (WORKFLOWS, &[UUID_ID, CREATED_AT, UPDATED_AT]),
                (INSTANCES, &[UUID_ID, CREATED_AT, UPDATED_AT]),
                (EVENTS, &[UUID_ID, CREATED_AT]),
            ],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self {
            database,
            dialect,
            handlers,
        })
    }

    /// Open using the database handle's reported [`SqlDialect`].
    pub async fn open_auto(
        database: Arc<dyn Database>,
        handlers: Arc<Handlers>,
    ) -> Result<Self, DatabaseError> {
        let dialect = match database.sql_dialect() {
            SqlDialect::Postgres => Dialect::Postgres,
            _ => Dialect::Sqlite,
        };
        Self::open(database, dialect, handlers).await
    }

    fn store(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

#[async_trait]
impl WorkflowProvider for DatabaseWorkflows {
    fn name(&self) -> &str {
        "database"
    }

    async fn create_workflow(&self, definition: Definition) -> Result<Workflow, WorkflowError> {
        let now = millisecond_now();
        let states = serde_json::to_value(&definition.states).map_err(|_| rows::decode())?;
        let row = self
            .store()
            .create(
                &name(WORKFLOWS),
                &[
                    (name("id"), Parameter::Uuid(Uuid::new_v4())),
                    (name("name"), Parameter::Text(&definition.name)),
                    (
                        name("initialState"),
                        Parameter::Text(&definition.initial_state),
                    ),
                    (name("states"), Parameter::Json(&states)),
                    (name("createdAt"), Parameter::Timestamp(now)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ],
                &[],
            )
            .await?
            .ok_or_else(rows::decode)?;
        Ok(rows::workflow(row)?)
    }

    async fn get_workflow(&self, id: Uuid) -> Result<Option<Workflow>, WorkflowError> {
        Ok(find_workflow(&self.store(), id).await?)
    }

    async fn list_workflows(&self) -> Result<Vec<Workflow>, WorkflowError> {
        let rows = self
            .store()
            .find_all(
                &name(WORKFLOWS),
                &[],
                &[
                    Order {
                        column: name("createdAt"),
                        descending: true,
                    },
                    Order {
                        column: name("id"),
                        descending: true,
                    },
                ],
            )
            .await?;
        rows.into_iter()
            .map(|row| rows::workflow(row).map_err(Into::into))
            .collect()
    }

    async fn start_instance(&self, workflow: Uuid, data: Data) -> Result<Instance, WorkflowError> {
        let store = self.store();
        let definition = find_workflow(&store, workflow)
            .await?
            .ok_or(WorkflowError::WorkflowNotFound(workflow))?;
        let now = millisecond_now();
        let data = Value::Object(data);
        let row = store
            .create(
                &name(INSTANCES),
                &[
                    (name("id"), Parameter::Uuid(Uuid::new_v4())),
                    (name("workflowId"), Parameter::Uuid(workflow)),
                    (
                        name("state"),
                        Parameter::Text(&definition.definition.initial_state),
                    ),
                    (name("data"), Parameter::Json(&data)),
                    (name("createdAt"), Parameter::Timestamp(now)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ],
                &[],
            )
            .await?
            .ok_or_else(rows::decode)?;
        Ok(rows::instance(row)?)
    }

    async fn get_instance(&self, id: Uuid) -> Result<Option<Instance>, WorkflowError> {
        let row = self
            .store()
            .find_by_id(&name(INSTANCES), Parameter::Uuid(id))
            .await?;
        Ok(row.map(rows::instance).transpose()?)
    }

    async fn transition(
        &self,
        instance: Uuid,
        action: &str,
        data: Option<Data>,
    ) -> Result<Instance, WorkflowError> {
        let action = action.to_owned();
        let dialect = self.dialect;
        let handlers = self.handlers.clone();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let current = lock_instance(transaction, dialect, instance).await?;
                let store = DataStore::in_transaction(transaction);
                let workflow = find_workflow(&store, current.workflow_id)
                    .await?
                    .ok_or(WorkflowError::WorkflowNotFound(current.workflow_id))?;
                apply_transition(&store, &handlers, current, workflow, &action, data).await
            })
        })
        .await
    }

    async fn get_history(&self, instance: Uuid) -> Result<Vec<Event>, WorkflowError> {
        let rows = self
            .store()
            .find_all(
                &name(EVENTS),
                &[Filter {
                    column: name("instanceId"),
                    comparison: Comparison::Equal(Parameter::Uuid(instance)),
                }],
                &[
                    Order {
                        column: name("createdAt"),
                        descending: false,
                    },
                    Order {
                        column: name("id"),
                        descending: false,
                    },
                ],
            )
            .await?;
        rows.into_iter()
            .map(|row| rows::event(row).map_err(Into::into))
            .collect()
    }

    async fn get_available_actions(&self, instance: Uuid) -> Result<Vec<String>, WorkflowError> {
        let instance = self
            .get_instance(instance)
            .await?
            .ok_or(WorkflowError::InstanceNotFound(instance))?;
        let workflow = self
            .get_workflow(instance.workflow_id)
            .await?
            .ok_or(WorkflowError::WorkflowNotFound(instance.workflow_id))?;
        Ok(workflow
            .definition
            .states
            .get(&instance.state)
            .map(|state| state.transitions.keys().cloned().collect())
            .unwrap_or_default())
    }
}

async fn lock_instance(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    instance: Uuid,
) -> Result<Instance, WorkflowError> {
    // SQLite must reserve its write lock before fetching the state.
    let sql = match dialect {
        Dialect::Sqlite => "UPDATE workflow_instances SET state = state WHERE id = $1 RETURNING *",
        Dialect::Postgres => "SELECT * FROM workflow_instances WHERE id = $1 FOR UPDATE",
    };
    let row = transaction
        .query(sql, &[Parameter::Uuid(instance)])
        .await?
        .rows
        .into_iter()
        .next()
        .ok_or(WorkflowError::InstanceNotFound(instance))?;
    Ok(rows::instance(row)?)
}

async fn apply_transition(
    store: &DataStore<'_>,
    handlers: &Handlers,
    current: Instance,
    workflow: Workflow,
    action: &str,
    patch: Option<Data>,
) -> Result<Instance, WorkflowError> {
    let state = workflow
        .definition
        .states
        .get(&current.state)
        .ok_or_else(|| WorkflowError::InvalidState(current.state.clone()))?;
    let transition = state
        .transitions
        .get(action)
        .ok_or_else(|| WorkflowError::InvalidAction {
            action: action.to_owned(),
            state: current.state.clone(),
        })?;
    let target = &transition.target;
    let entry = workflow
        .definition
        .states
        .get(target)
        .and_then(|state| state.on_enter.as_deref());
    let guard = handlers.guard(transition.guard.as_deref())?;
    let mut context = Context {
        instance_id: current.id,
        workflow_id: current.workflow_id,
        action,
        from_state: &current.state,
        to_state: target,
        data: current.data,
        workflow: &workflow,
    };
    if let Some(patch) = &patch {
        context.data.extend(patch.clone());
    }
    if let Some((key, guard)) = guard {
        if !guard.allows(&context).await? {
            return Err(WorkflowError::GuardRejected {
                instance: current.id,
                action: action.to_owned(),
                guard: key.to_owned(),
            });
        }
    }
    for handler in handlers.effects(
        state.on_exit.as_deref(),
        transition.action.as_deref(),
        entry,
    )? {
        handler.run(&mut context).await?;
    }
    let previous = DateTime::parse_from_rfc3339(&current.updated_at)
        .map_err(|_| rows::decode())?
        .with_timezone(&Utc);
    let now = millisecond_now().max(previous + TimeDelta::milliseconds(1));
    let data = Value::Object(context.data);
    let updated = store
        .update_by_id(
            &name(INSTANCES),
            Parameter::Uuid(current.id),
            &[
                (name("state"), Parameter::Text(target)),
                (name("data"), Parameter::Json(&data)),
                (name("updatedAt"), Parameter::Timestamp(now)),
            ],
        )
        .await?
        .ok_or(WorkflowError::InstanceNotFound(current.id))?;
    let patch = patch.map(Value::Object);
    let snapshot = patch
        .as_ref()
        .map_or(Parameter::Null(ParameterType::Json), Parameter::Json);
    store
        .create(
            &name(EVENTS),
            &[
                (name("id"), Parameter::Uuid(Uuid::new_v4())),
                (name("instanceId"), Parameter::Uuid(current.id)),
                (name("action"), Parameter::Text(action)),
                (name("fromState"), Parameter::Text(&current.state)),
                (name("toState"), Parameter::Text(target)),
                (name("data"), snapshot),
                (name("createdAt"), Parameter::Timestamp(now)),
            ],
            &[],
        )
        .await?
        .ok_or_else(rows::decode)?;
    Ok(rows::instance(updated)?)
}

async fn find_workflow(store: &DataStore<'_>, id: Uuid) -> Result<Option<Workflow>, DatabaseError> {
    store
        .find_by_id(&name(WORKFLOWS), Parameter::Uuid(id))
        .await?
        .map(rows::workflow)
        .transpose()
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("known workflow table or column")
}

fn millisecond_now() -> DateTime<Utc> {
    DateTime::from_timestamp_millis(Utc::now().timestamp_millis())
        .expect("current time fits the database timestamp")
}
