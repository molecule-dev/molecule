use std::{collections::BTreeMap, sync::Arc};

use chrono::Utc;
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, Row, SqlDialect, Transaction,
        with_transaction,
    },
};
use uuid::Uuid;

use crate::{Rating, RatingStats, Review, ReviewInput, ReviewPage, ReviewPatch, ReviewQuery};

#[derive(Clone)]
pub struct Reviews {
    database: Arc<dyn Database>,
}

impl Reviews {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("molecule.reviews.schema").await?;
        for sql in include_str!("../schema/reviews.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(sql, &[]).await?;
        }
        if database.sql_dialect() == SqlDialect::Postgres {
            ensure_postgres_defaults(transaction.as_mut()).await?;
        }
        transaction.commit().await?;
        Ok(Self { database })
    }

    pub async fn create(
        &self,
        resource_type: &str,
        resource_id: &str,
        user_id: Uuid,
        input: ReviewInput,
    ) -> Result<Review, DatabaseError> {
        let now = Utc::now();
        let fields = [
            bind("id", Parameter::Uuid(Uuid::new_v4())),
            bind("resourceType", Parameter::Text(resource_type)),
            bind("resourceId", Parameter::Text(resource_id)),
            bind("userId", Parameter::Uuid(user_id)),
            bind(
                "rating",
                Parameter::Integer(i64::from(input.rating.value())),
            ),
            bind("title", Parameter::Text(&input.title)),
            bind("body", Parameter::Text(&input.body)),
            bind("createdAt", Parameter::Timestamp(now)),
            bind("updatedAt", Parameter::Timestamp(now)),
        ];
        self.data()
            .create(&id("reviews"), &fields, &[])
            .await?
            .ok_or_else(decode_error)
            .and_then(review)
    }

    pub async fn list(
        &self,
        resource_type: &str,
        resource_id: &str,
        options: ReviewQuery,
    ) -> Result<ReviewPage, DatabaseError> {
        let page = Page {
            limit: options.limit,
            offset: options.offset,
        };
        let order = [options.sort.column(), "id"].map(|column| Order {
            column: id(column),
            descending: !options.ascending,
        });
        let (rows, total) = self
            .data()
            .find_many_with_count(
                &id("reviews"),
                &target(resource_type, resource_id),
                &order,
                page,
            )
            .await?;
        Ok(ReviewPage {
            data: rows.into_iter().map(review).collect::<Result<_, _>>()?,
            total,
            limit: page.limit,
            offset: page.offset,
        })
    }

    pub async fn get(&self, review_id: Uuid) -> Result<Option<Review>, DatabaseError> {
        self.data()
            .find_by_id(&id("reviews"), Parameter::Uuid(review_id))
            .await?
            .map(review)
            .transpose()
    }

    pub async fn update(
        &self,
        review_id: Uuid,
        user_id: Uuid,
        patch: ReviewPatch,
    ) -> Result<Option<Review>, DatabaseError> {
        let mut fields = vec![bind("updatedAt", Parameter::Timestamp(Utc::now()))];
        if let Some(rating) = patch.rating {
            fields.push(bind(
                "rating",
                Parameter::Integer(i64::from(rating.value())),
            ));
        }
        if let Some(title) = &patch.title {
            fields.push(bind("title", Parameter::Text(title)));
        }
        if let Some(body) = &patch.body {
            fields.push(bind("body", Parameter::Text(body)));
        }
        self.data()
            .update_where(&id("reviews"), &owned(review_id, user_id), &fields)
            .await?
            .into_iter()
            .next()
            .map(review)
            .transpose()
    }

    pub async fn delete(&self, review_id: Uuid, user_id: Uuid) -> Result<bool, DatabaseError> {
        let count = self
            .data()
            .delete_count(&id("reviews"), &owned(review_id, user_id))
            .await?;
        Ok(count > 0)
    }

    pub async fn rating(
        &self,
        resource_type: &str,
        resource_id: &str,
    ) -> Result<RatingStats, DatabaseError> {
        let result = self.database.query(
            "SELECT rating, COUNT(*) AS count FROM reviews WHERE \"resourceType\" = $1 AND \"resourceId\" = $2 GROUP BY rating",
            &[Parameter::Text(resource_type), Parameter::Text(resource_id)],
        ).await?;
        let mut distribution: BTreeMap<_, _> = (1..=5).map(|rating| (rating, 0)).collect();
        let mut count = 0u64;
        let mut sum = 0u128;
        for row in result.rows {
            let rating = rating_cell(&row)?.value();
            let amount = integer(&row, "count")?;
            distribution.insert(rating, amount);
            count = count.checked_add(amount).ok_or_else(decode_error)?;
            sum += u128::from(rating) * u128::from(amount);
        }
        let average = if count == 0 {
            0.0
        } else {
            let scaled = (sum * 20 + u128::from(count)) / (u128::from(count) * 2);
            f64::from(u32::try_from(scaled).map_err(|_| decode_error())?) / 10.0
        };
        Ok(RatingStats {
            average,
            count,
            distribution,
        })
    }

    pub async fn mark_helpful(&self, review_id: Uuid, user_id: Uuid) -> Result<(), DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let vote = transaction
                    .query(
                        "INSERT INTO review_helpful (\"reviewId\", \"userId\", \"createdAt\")
                 SELECT id, $2, $3 FROM reviews WHERE id = $1
                 ON CONFLICT (\"reviewId\", \"userId\") DO NOTHING RETURNING \"reviewId\"",
                        &[
                            Parameter::Uuid(review_id),
                            Parameter::Uuid(user_id),
                            Parameter::Timestamp(Utc::now()),
                        ],
                    )
                    .await?;
                if !vote.rows.is_empty() {
                    transaction
                        .query(
                            "UPDATE reviews SET helpful = helpful + 1 WHERE id = $1",
                            &[Parameter::Uuid(review_id)],
                        )
                        .await?;
                }
                Ok::<_, DatabaseError>(())
            })
        })
        .await
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

async fn ensure_postgres_defaults(transaction: &mut dyn Transaction) -> Result<(), DatabaseError> {
    const MISSING_DEFAULT: &str = "SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass($1) AND attname = $2 AND NOT atthasdef";
    for (table, column, default) in [
        ("reviews", "id", "gen_random_uuid()"),
        ("reviews", "createdAt", "now()"),
        ("reviews", "updatedAt", "now()"),
        ("review_helpful", "createdAt", "now()"),
    ] {
        let missing = transaction
            .query(
                MISSING_DEFAULT,
                &[Parameter::Text(table), Parameter::Text(column)],
            )
            .await?;
        if !missing.rows.is_empty() {
            let statement =
                format!(r#"ALTER TABLE "{table}" ALTER COLUMN "{column}" SET DEFAULT {default}"#);
            transaction.query(&statement, &[]).await?;
        }
    }
    Ok(())
}

fn target<'a>(resource_type: &'a str, resource_id: &'a str) -> [Filter<'a>; 2] {
    [
        equal("resourceType", Parameter::Text(resource_type)),
        equal("resourceId", Parameter::Text(resource_id)),
    ]
}

fn owned(review_id: Uuid, user_id: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(review_id)),
        equal("userId", Parameter::Uuid(user_id)),
    ]
}

fn id(field: &str) -> Identifier {
    Identifier::new(field).expect("known review column")
}

fn bind<'a>(field: &str, data: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (id(field), data)
}

fn equal<'a>(field: &str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: id(field),
        comparison: Comparison::Equal(parameter),
    }
}

fn review(mut row: Row) -> Result<Review, DatabaseError> {
    Ok(Review {
        rating: rating_cell(&row)?,
        helpful: integer(&row, "helpful")?,
        id: text(&mut row, "id")?.parse().map_err(|_| decode_error())?,
        user_id: text(&mut row, "userId")?
            .parse()
            .map_err(|_| decode_error())?,
        resource_type: text(&mut row, "resourceType")?,
        resource_id: text(&mut row, "resourceId")?,
        title: text(&mut row, "title")?,
        body: text(&mut row, "body")?,
        created_at: text(&mut row, "createdAt")?,
        updated_at: text(&mut row, "updatedAt")?,
    })
}

fn rating_cell(row: &Row) -> Result<Rating, DatabaseError> {
    u8::try_from(integer(row, "rating")?)
        .ok()
        .and_then(Rating::new)
        .ok_or_else(decode_error)
}

fn integer(row: &Row, field: &str) -> Result<u64, DatabaseError> {
    match row.get(field) {
        Some(Cell::Integer(value)) => u64::try_from(*value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn text(row: &mut Row, field: &str) -> Result<String, DatabaseError> {
    match row.remove(field) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(decode_error()),
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
