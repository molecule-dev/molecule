use std::sync::Arc;

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
};
use serde::Serialize;
use uuid::Uuid;

const SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS bookmarks (
    id UUID PRIMARY KEY NOT NULL,
    "userId" UUID NOT NULL,
    "resourceType" VARCHAR(255) NOT NULL,
    "resourceId" VARCHAR(255) NOT NULL,
    folder VARCHAR(255),
    "createdAt" TIMESTAMPTZ NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    UNIQUE ("userId", "resourceType", "resourceId")
)"#;
const INDEXES: [&str; 3] = [
    r#"CREATE INDEX IF NOT EXISTS idx_bookmarks_user_created ON bookmarks ("userId", "createdAt" DESC)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_bookmarks_resource ON bookmarks ("resourceType", "resourceId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_bookmarks_folder ON bookmarks ("userId", folder)"#,
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Bookmark {
    id: String,
    user_id: String,
    resource_type: String,
    resource_id: String,
    folder: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Serialize)]
pub(crate) struct Listed {
    data: Vec<Bookmark>,
    total: u64,
    limit: u32,
    offset: u32,
}

pub(crate) struct Store {
    database: Arc<dyn Database>,
    table: Identifier,
}

impl Store {
    pub(crate) async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        transaction.query(SCHEMA, &[]).await?;
        for index in INDEXES {
            transaction.query(index, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self {
            database,
            table: name("bookmarks"),
        })
    }

    pub(crate) async fn add(
        &self,
        user: Uuid,
        resource_type: &str,
        resource_id: &str,
        folder: Option<&str>,
    ) -> Result<Bookmark, DatabaseError> {
        let mut transaction = self.database.begin().await?;
        let store = DataStore::in_transaction(transaction.as_mut());
        let fields = owned(user, resource_type, resource_id);
        let now = Utc::now();
        let values = [
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("userId"), Parameter::Uuid(user)),
            (name("resourceType"), Parameter::Text(resource_type)),
            (name("resourceId"), Parameter::Text(resource_id)),
            (
                name("folder"),
                folder.map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
            ),
            (name("createdAt"), Parameter::Timestamp(now)),
            (name("updatedAt"), Parameter::Timestamp(now)),
        ];
        let conflict = ["userId", "resourceType", "resourceId"].map(name);
        let stored = store.create(&self.table, &values, &conflict).await?;
        let row = match stored {
            Some(created) => created,
            None => store
                .find_one(&self.table, &fields)
                .await?
                .ok_or_else(decode_error)?,
        };
        let bookmark = Bookmark::try_from(row)?;
        transaction.commit().await?;
        Ok(bookmark)
    }

    pub(crate) async fn list(
        &self,
        user: Uuid,
        resource_type: Option<&str>,
        folder: Option<&str>,
        page: Page,
    ) -> Result<Listed, DatabaseError> {
        let store = DataStore::new(self.database.clone());
        let mut filters = vec![owner(user)];
        filters.extend(
            [("resourceType", resource_type), ("folder", folder)]
                .into_iter()
                .filter_map(|(column, value)| {
                    Some(Filter {
                        column: name(column),
                        comparison: Comparison::Equal(Parameter::Text(value?)),
                    })
                }),
        );
        let order = [Order {
            column: name("createdAt"),
            descending: true,
        }];
        let (rows, total) = tokio::try_join!(
            store.find_many(&self.table, &filters, &order, page),
            store.count(&self.table, &filters),
        )?;
        let data = rows
            .into_iter()
            .map(Bookmark::try_from)
            .collect::<Result<_, _>>()?;
        Ok(Listed {
            data,
            total,
            limit: page.limit.get(),
            offset: page.offset,
        })
    }

    pub(crate) async fn folders(&self, user: Uuid) -> Result<Vec<String>, DatabaseError> {
        let store = DataStore::new(self.database.clone());
        let filters = [
            owner(user),
            Filter {
                column: name("folder"),
                comparison: Comparison::IsNotNull,
            },
        ];
        let bookmarks = store.find_all(&self.table, &filters, &[]).await?;
        let mut folders = bookmarks
            .into_iter()
            .map(|mut row| take_text(&mut row, "folder"))
            .collect::<Result<Vec<_>, _>>()?;
        folders.retain(|folder| !folder.is_empty());
        folders.sort_by(|first, second| first.encode_utf16().cmp(second.encode_utf16()));
        folders.dedup();
        Ok(folders)
    }

    pub(crate) async fn check(
        &self,
        user: Uuid,
        kind: &str,
        id: &str,
    ) -> Result<bool, DatabaseError> {
        let store = DataStore::new(self.database.clone());
        Ok(store
            .find_one(&self.table, &owned(user, kind, id))
            .await?
            .is_some())
    }

    pub(crate) async fn remove(
        &self,
        user: Uuid,
        kind: &str,
        id: &str,
    ) -> Result<(), DatabaseError> {
        let store = DataStore::new(self.database.clone());
        store
            .delete_where(&self.table, &owned(user, kind, id))
            .await?;
        Ok(())
    }
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn owner(user: Uuid) -> Filter<'static> {
    Filter {
        column: name("userId"),
        comparison: Comparison::Equal(Parameter::Uuid(user)),
    }
}

fn owned<'a>(user: Uuid, resource_type: &'a str, resource_id: &'a str) -> [Filter<'a>; 3] {
    [
        owner(user),
        Filter {
            column: name("resourceType"),
            comparison: Comparison::Equal(Parameter::Text(resource_type)),
        },
        Filter {
            column: name("resourceId"),
            comparison: Comparison::Equal(Parameter::Text(resource_id)),
        },
    ]
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn take_text(row: &mut Row, field: &str) -> Result<String, DatabaseError> {
    if let Some(Cell::Text(value)) = row.remove(field) {
        return Ok(value);
    }
    Err(decode_error())
}

impl TryFrom<Row> for Bookmark {
    type Error = DatabaseError;

    fn try_from(mut row: Row) -> Result<Self, Self::Error> {
        let folder = match row.remove("folder") {
            Some(Cell::Text(value)) => Some(value),
            Some(Cell::Null) => None,
            _ => return Err(decode_error()),
        };
        Ok(Self {
            id: take_text(&mut row, "id")?,
            user_id: take_text(&mut row, "userId")?,
            resource_type: take_text(&mut row, "resourceType")?,
            resource_id: take_text(&mut row, "resourceId")?,
            folder,
            created_at: take_text(&mut row, "createdAt")?,
            updated_at: take_text(&mut row, "updatedAt")?,
        })
    }
}
