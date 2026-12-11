use std::{
    collections::HashSet,
    num::NonZeroU32,
    sync::{Arc, LazyLock},
};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    bond::Registry,
    data_store::{Comparison, DataStore, Filter as Where, Identifier, Order, Page as Pagination},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
        with_transaction,
    },
    search::{Document, FieldType, IndexSchema, SEARCH},
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{Breadcrumb, Create, Filter, Page, Space, Update};

const PAGES: &str = "wiki_pages";
const SPACES: &str = "wiki_spaces";
static INDEX_SCHEMA: LazyLock<IndexSchema> = LazyLock::new(|| IndexSchema {
    fields: [
        ("title", FieldType::Text),
        ("body", FieldType::Text),
        ("space_id", FieldType::Keyword),
        ("slug", FieldType::Keyword),
        ("is_published", FieldType::Boolean),
    ]
    .map(|(name, field)| (name.to_owned(), field))
    .into_iter()
    .collect(),
    searchable_fields: Some(["title", "body"].map(str::to_owned).to_vec()),
    filterable_fields: ["space_id", "is_published"].map(str::to_owned).to_vec(),
    ..IndexSchema::default()
});
const SUBTREE: &str = r#"WITH RECURSIVE subtree(id) AS (
    SELECT id FROM wiki_pages WHERE id = $1 AND space_id = $2
    UNION
    SELECT child.id FROM wiki_pages AS child JOIN subtree ON child.parent_id = subtree.id
    WHERE child.space_id = $2
)"#;

#[derive(Debug)]
pub enum WikiError {
    SpaceNotFound,
    PageNotFound,
    InvalidParent,
    SlugConflict,
    Database,
}

impl From<DatabaseError> for WikiError {
    fn from(_error: DatabaseError) -> Self {
        Self::Database
    }
}

#[derive(Clone)]
pub struct WikiPages {
    database: Arc<dyn Database>,
    registry: Arc<Registry>,
}

impl WikiPages {
    pub async fn open(
        database: Arc<dyn Database>,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("wiki_pages").await?;
        for statement in include_str!("schema.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        if database.sql_dialect() == SqlDialect::Postgres {
            let missing = transaction
                .query(
                    "SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema()
                     AND table_name IN ('wiki_spaces', 'wiki_pages') AND column_name = 'id' AND column_default IS NULL",
                    &[],
                )
                .await?;
            for table in [SPACES, PAGES] {
                if missing.rows.iter().any(
                    |row| matches!(row.get("table_name"), Some(Cell::Text(name)) if name == table),
                ) {
                    transaction
                        .query(
                            &format!(
                                "ALTER TABLE {table} ALTER COLUMN id SET DEFAULT gen_random_uuid()"
                            ),
                            &[],
                        )
                        .await?;
                }
            }
        }
        transaction.commit().await?;
        Ok(Self { database, registry })
    }

    pub async fn space(&self, id: Uuid) -> Result<Option<Space>, DatabaseError> {
        self.data()
            .find_by_id(&column(SPACES), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn accessible_space(
        &self,
        id: Uuid,
        actor: Uuid,
    ) -> Result<Option<Space>, DatabaseError> {
        Ok(self.space(id).await?.filter(|space| space.can_read(actor)))
    }

    pub async fn page(&self, id: Uuid) -> Result<Option<Page>, DatabaseError> {
        page(&self.data(), id).await
    }

    pub async fn visible_page(&self, id: Uuid, actor: Uuid) -> Result<Option<Page>, DatabaseError> {
        let Some(page) = self.page(id).await? else {
            return Ok(None);
        };
        Ok(self
            .accessible_space(page.space_id, actor)
            .await?
            .map(|_| page))
    }

    pub async fn read_slug(&self, space: Uuid, slug: &str) -> Result<Option<Page>, DatabaseError> {
        self.data()
            .find_one(
                &column(PAGES),
                &[
                    matches("space_id", Parameter::Uuid(space)),
                    matches("slug", Parameter::Text(slug)),
                ],
            )
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn list(&self, space: Uuid, filter: Filter) -> Result<Vec<Page>, DatabaseError> {
        let mut filters = vec![matches("space_id", Parameter::Uuid(space))];
        if let Some(parent) = filter.parent_id {
            filters.push(Where {
                column: column("parent_id"),
                comparison: parent.map_or(Comparison::IsNull, |id| {
                    Comparison::Equal(Parameter::Uuid(id))
                }),
            });
        }
        if let Some(published) = filter.is_published {
            filters.push(matches("is_published", Parameter::Boolean(published)));
        }
        let ordering = ["position", "created_at", "id"].map(|key| Order {
            column: column(key),
            descending: false,
        });
        let page = Pagination {
            limit: NonZeroU32::MAX,
            offset: 0,
        };
        let rows = self
            .data()
            .find_many(&column(PAGES), &filters, &ordering, page)
            .await?;
        rows.into_iter().map(decode).collect()
    }

    pub async fn count(&self, space: Uuid) -> Result<u64, DatabaseError> {
        self.data()
            .count(
                &column(PAGES),
                &[matches("space_id", Parameter::Uuid(space))],
            )
            .await
    }

    pub async fn breadcrumbs(
        &self,
        first: Page,
        max_depth: u32,
    ) -> Result<Vec<Breadcrumb>, DatabaseError> {
        let space = first.space_id;
        let mut next = Some(first);
        let mut seen = HashSet::new();
        let mut trail = Vec::new();
        while let Some(page) = next {
            if trail.len() >= max_depth as usize || page.space_id != space || !seen.insert(page.id)
            {
                break;
            }
            let parent = page.parent_id;
            trail.push(Breadcrumb::from(page));
            next = if let Some(parent) = parent {
                self.page(parent).await?
            } else {
                None
            };
        }
        trail.reverse();
        Ok(trail)
    }

    pub async fn create_owned(&self, actor: Uuid, input: Create) -> Result<Page, WikiError> {
        let result = with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                let space = lock_owned_space(&data, input.space_id, actor)
                    .await?
                    .ok_or(WikiError::SpaceNotFound)?;
                validate_parent(&data, input.space_id, input.parent_id, None).await?;
                let now = Parameter::Timestamp(Utc::now());
                let slug = input.slug.unwrap_or_else(|| {
                    molecule_api_utilities::slug::slugify(
                        &input.title,
                        &molecule_api_utilities::slug::Options {
                            max_length: 120,
                            ..Default::default()
                        },
                    )
                });
                let row = data
                    .create(
                        &column(PAGES),
                        &[
                            ("id", Parameter::Uuid(Uuid::new_v4())),
                            ("space_id", Parameter::Uuid(input.space_id)),
                            ("parent_id", nullable_uuid(input.parent_id)),
                            ("slug", Parameter::Text(&slug)),
                            ("title", Parameter::Text(&input.title)),
                            ("body", Parameter::Text(&input.body)),
                            ("position", Parameter::Integer(i64::from(input.position))),
                            ("is_published", Parameter::Boolean(input.is_published)),
                            ("created_at", now),
                            ("updated_at", now),
                        ]
                        .map(field),
                        &[],
                    )
                    .await
                    .map_err(write_error)?
                    .ok_or_else(invalid_row)?;
                Ok::<_, WikiError>((decode(row)?, space.is_public))
            })
        })
        .await?;
        self.update_index(&result.0, result.1).await;
        Ok(result.0)
    }

    pub async fn update_owned(
        &self,
        actor: Uuid,
        id: Uuid,
        patch: Update,
    ) -> Result<Page, WikiError> {
        let before = self.page(id).await?.ok_or(WikiError::PageNotFound)?;
        let result = with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                let space = lock_owned_space(&data, before.space_id, actor)
                    .await?
                    .ok_or(WikiError::PageNotFound)?;
                let current = page(&data, id)
                    .await?
                    .filter(|page| page.space_id == space.id)
                    .ok_or(WikiError::PageNotFound)?;
                let mut fields = Vec::new();
                if let Some(parent) = patch.parent_id {
                    validate_parent(&data, space.id, parent, Some(id)).await?;
                    fields.push(field(("parent_id", nullable_uuid(parent))));
                }
                fields.extend(
                    patch
                        .slug
                        .as_deref()
                        .map(|value| field(("slug", Parameter::Text(value)))),
                );
                fields.extend(
                    patch
                        .title
                        .as_deref()
                        .map(|value| field(("title", Parameter::Text(value)))),
                );
                fields.extend(
                    patch
                        .body
                        .as_deref()
                        .map(|value| field(("body", Parameter::Text(value)))),
                );
                fields.extend(
                    patch
                        .position
                        .map(|value| field(("position", Parameter::Integer(i64::from(value))))),
                );
                fields.extend(
                    patch
                        .is_published
                        .map(|value| field(("is_published", Parameter::Boolean(value)))),
                );
                if fields.is_empty() {
                    return Ok::<_, WikiError>((current, space.is_public));
                }
                fields.push(field(("updated_at", Parameter::Timestamp(Utc::now()))));
                let row = data
                    .update_by_id(&column(PAGES), Parameter::Uuid(id), &fields)
                    .await
                    .map_err(write_error)?
                    .ok_or(WikiError::PageNotFound)?;
                Ok((decode(row)?, space.is_public))
            })
        })
        .await?;
        self.update_index(&result.0, result.1).await;
        Ok(result.0)
    }

    pub async fn delete_owned(&self, actor: Uuid, id: Uuid) -> Result<(), WikiError> {
        let before = self.page(id).await?.ok_or(WikiError::PageNotFound)?;
        let ids = with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let space = before.space_id;
                let locked = lock_owned_space(&DataStore::in_transaction(transaction), space, actor).await?;
                if locked.is_none() {
                    return Err(WikiError::PageNotFound);
                }
                let parameters = [Parameter::Uuid(id), Parameter::Uuid(space)];
                let selected = transaction.query(&format!("{SUBTREE} SELECT id FROM subtree"), &parameters).await?;
                if selected.rows.is_empty() {
                    return Err(WikiError::PageNotFound);
                }
                let ids = selected.rows.into_iter().map(|row| {
                    if let Some(Cell::Text(id)) = row.get("id") {
                        return id.parse::<Uuid>().map_err(|_| invalid_row());
                    }
                    Err(invalid_row())
                }).collect::<Result<Vec<_>, _>>()?;
                // Legacy schemas allowed a parent from a different space and could cascade into it.
                transaction.query(&format!(
                    "{SUBTREE} UPDATE wiki_pages SET parent_id = NULL WHERE space_id <> $2 AND parent_id IN (SELECT id FROM subtree)",
                ), &parameters).await?;
                transaction.query(&format!(
                    "{SUBTREE} DELETE FROM wiki_pages WHERE space_id = $2 AND id IN (SELECT id FROM subtree)",
                ), &parameters).await?;
                Ok(ids)
            })
        }).await?;
        if let Some(search) = self.registry.get(SEARCH) {
            for id in ids {
                let _result = search.delete(PAGES, &id.to_string()).await;
            }
        }
        Ok(())
    }

    async fn update_index(&self, page: &Page, public: bool) {
        let Some(search) = self.registry.get(SEARCH) else {
            return;
        };
        let id = page.id.to_string();
        if !public || !page.is_published {
            let _result = search.delete(PAGES, &id).await;
            return;
        }
        if search
            .create_index(PAGES, Some(&INDEX_SCHEMA))
            .await
            .is_err()
        {
            return;
        }
        let document = Document::from_iter([
            ("title".to_owned(), Value::String(page.title.clone())),
            ("body".to_owned(), Value::String(page.body.clone())),
            (
                "space_id".to_owned(),
                Value::String(page.space_id.to_string()),
            ),
            ("slug".to_owned(), Value::String(page.slug.clone())),
            ("is_published".to_owned(), Value::Bool(true)),
        ]);
        let _result = search.index(PAGES, &id, &document).await;
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

async fn lock_owned_space(
    data: &DataStore<'_>,
    space: Uuid,
    actor: Uuid,
) -> Result<Option<Space>, DatabaseError> {
    let rows = data
        .update_where(
            &column(SPACES),
            &[
                matches("id", Parameter::Uuid(space)),
                matches("owner_id", Parameter::Uuid(actor)),
            ],
            &[field(("id", Parameter::Uuid(space)))],
        )
        .await?;
    rows.into_iter().next().map(decode).transpose()
}

async fn page(data: &DataStore<'_>, id: Uuid) -> Result<Option<Page>, DatabaseError> {
    data.find_by_id(&column(PAGES), Parameter::Uuid(id))
        .await?
        .map(decode)
        .transpose()
}

async fn validate_parent(
    data: &DataStore<'_>,
    space: Uuid,
    mut parent: Option<Uuid>,
    child: Option<Uuid>,
) -> Result<(), WikiError> {
    let mut seen: HashSet<_> = child.into_iter().collect();
    while let Some(id) = parent {
        if !seen.insert(id) {
            return Err(WikiError::InvalidParent);
        }
        let ancestor = page(data, id)
            .await?
            .filter(|page| page.space_id == space)
            .ok_or(WikiError::InvalidParent)?;
        parent = ancestor.parent_id;
    }
    Ok(())
}

fn matches<'a>(name: &str, value: Parameter<'a>) -> Where<'a> {
    Where {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn field<'a>((name, value): (&str, Parameter<'a>)) -> (Identifier, Parameter<'a>) {
    (column(name), value)
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed wiki table or column")
}

fn nullable_uuid(value: Option<Uuid>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)
}

fn write_error(error: DatabaseError) -> WikiError {
    match error.kind() {
        ErrorKind::UniqueViolation => WikiError::SlugConflict,
        _ => WikiError::Database,
    }
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let object = row
        .into_iter()
        .map(|(name, value)| {
            let value = match value {
                Cell::Null => Value::Null,
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Integer(value) if matches!(name.as_str(), "is_public" | "is_published") => {
                    Value::Bool(value != 0)
                }
                Cell::Integer(value) => Value::from(value),
                Cell::Text(value) if matches!(name.as_str(), "created_at" | "updated_at") => {
                    DateTime::parse_from_rfc3339(&value).map_or(Value::String(value), |date| {
                        Value::String(
                            date.with_timezone(&Utc)
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })
                }
                Cell::Text(value) => Value::String(value),
                _ => return Err(invalid_row()),
            };
            Ok((name, value))
        })
        .collect::<Result<Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(object)).map_err(|_| invalid_row())
}
