use std::{
    collections::VecDeque,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
};

use molecule_api::database::{
    Connection, Database, DatabaseError, DatabaseFuture, ErrorKind, Parameter, QueryResult,
    Transaction,
};
use serde::Serialize;
use serde_json::{Value, json};

use crate::lock;

#[derive(Clone)]
pub struct RecordedQuery {
    pub sql: String,
    pub values: Vec<Value>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DatabaseEvent {
    Connect,
    Begin,
    Savepoint,
    Commit,
    Rollback,
    Close,
}

#[derive(Clone, Default)]
pub struct MockDatabase {
    state: Arc<Mutex<State>>,
    allow_queries_after_close: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct MockPoolStats {
    pub total: usize,
    pub idle: usize,
    pub waiting: usize,
}

struct State {
    queries: Vec<RecordedQuery>,
    events: Vec<DatabaseEvent>,
    next: VecDeque<Result<QueryResult, ErrorKind>>,
    fallback: QueryResult,
    closed: bool,
}

impl Default for State {
    fn default() -> Self {
        Self {
            queries: Vec::new(),
            events: Vec::new(),
            next: VecDeque::new(),
            fallback: QueryResult {
                row_count: Some(0),
                ..QueryResult::default()
            },
            closed: false,
        }
    }
}

impl MockDatabase {
    /// Create a pool whose close operation preserves the published fixture's availability.
    pub fn published() -> Self {
        Self {
            allow_queries_after_close: true,
            ..Self::default()
        }
    }

    pub fn stats(&self) -> MockPoolStats {
        let available = usize::from(!lock(&self.state).closed);
        MockPoolStats {
            total: available,
            idle: available,
            waiting: 0,
        }
    }

    pub fn queries(&self) -> Vec<RecordedQuery> {
        lock(&self.state).queries.clone()
    }

    pub fn events(&self) -> Vec<DatabaseEvent> {
        lock(&self.state).events.clone()
    }

    pub fn set_query_result(&self, result: QueryResult) {
        lock(&self.state).fallback = result;
    }

    pub fn set_query_result_once(&self, result: QueryResult) {
        lock(&self.state).next.push_back(Ok(result));
    }

    pub fn fail_next(&self, error: ErrorKind) {
        lock(&self.state).next.push_back(Err(error));
    }

    pub fn reset(&self) {
        *lock(&self.state) = State::default();
    }

    fn record_query(
        &self,
        sql: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<QueryResult, DatabaseError> {
        let mut state = lock(&self.state);
        if state.closed {
            return Err(error(ErrorKind::Connection));
        }
        state.queries.push(RecordedQuery {
            sql: sql.to_owned(),
            values: parameters.iter().map(parameter).collect(),
        });
        state
            .next
            .pop_front()
            .unwrap_or_else(|| {
                let result = &state.fallback;
                Ok(QueryResult {
                    rows: result.rows.clone(),
                    row_count: result.row_count,
                    fields: result.fields.clone(),
                })
            })
            .map_err(error)
    }

    fn start(&self, event: DatabaseEvent) -> Result<(), DatabaseError> {
        let mut state = lock(&self.state);
        if state.closed {
            return Err(error(ErrorKind::Connection));
        }
        state.events.push(event);
        Ok(())
    }
}

impl Database for MockDatabase {
    fn query<'a>(
        &'a self,
        sql: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move { self.record_query(sql, parameters) })
    }

    fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
        Box::pin(async move {
            self.start(DatabaseEvent::Connect)?;
            Ok(Box::new(MockConnection(self.clone())) as Box<dyn Connection>)
        })
    }

    fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
        Box::pin(async move {
            self.start(DatabaseEvent::Begin)?;
            Ok(Box::new(MockTransaction::new(self.clone())) as Box<dyn Transaction>)
        })
    }

    fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            let mut state = lock(&self.state);
            if !self.allow_queries_after_close && !state.closed {
                state.closed = true;
                state.events.push(DatabaseEvent::Close);
            }
        })
    }
}

struct MockConnection(MockDatabase);

impl Connection for MockConnection {
    fn query<'a>(
        &'a mut self,
        sql: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move { self.0.record_query(sql, parameters) })
    }
}

struct MockTransaction {
    database: MockDatabase,
    finished: bool,
}

impl MockTransaction {
    fn new(database: MockDatabase) -> Self {
        Self {
            database,
            finished: false,
        }
    }

    fn finish(&mut self, event: DatabaseEvent) {
        self.finished = true;
        lock(&self.database.state).events.push(event);
    }
}

impl Drop for MockTransaction {
    fn drop(&mut self) {
        if !self.finished {
            self.finish(DatabaseEvent::Rollback);
        }
    }
}

impl Connection for MockTransaction {
    fn query<'a>(
        &'a mut self,
        sql: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async move { self.database.record_query(sql, parameters) })
    }
}

impl Transaction for MockTransaction {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        Box::pin(async move {
            self.database.start(DatabaseEvent::Savepoint)?;
            Ok(Box::new(Self::new(self.database.clone())) as Box<dyn Transaction>)
        })
    }

    fn commit<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.finish(DatabaseEvent::Commit);
            Ok(())
        })
    }

    fn rollback<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.finish(DatabaseEvent::Rollback);
            Ok(())
        })
    }
}

fn parameter(value: &Parameter<'_>) -> Value {
    match value {
        Parameter::Null(_) => Value::Null,
        Parameter::Boolean(value) => json!(value),
        Parameter::Integer(value) => json!(value),
        Parameter::Float(value) => json!(value),
        Parameter::Text(value) => json!(value),
        Parameter::Bytes(value) => json!(value),
        Parameter::Uuid(value) => json!(value),
        Parameter::Date(value) => json!(value),
        Parameter::Timestamp(value) => json!(value),
        Parameter::Json(value) => (*value).clone(),
    }
}

fn error(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}
