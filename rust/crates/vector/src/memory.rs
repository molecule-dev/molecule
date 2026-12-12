use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::num::NonZeroUsize;
use std::sync::RwLock;

use async_trait::async_trait;
use indexmap::IndexMap;
use molecule_api::vector::{
    Collection, Condition, Filter, Match, Membership, MembershipValue, Metric, Query, Record,
    Scalar, VectorError, VectorStore,
};
use serde_json::{Number, Value};

use crate::Result;

struct Table {
    dimension: NonZeroUsize,
    metric: Metric,
    records: IndexMap<String, Record>,
}

/// An instance-local vector store that ranks all matching embeddings.
#[derive(Default)]
pub struct Memory(RwLock<BTreeMap<String, Table>>);

#[async_trait]
impl VectorStore for Memory {
    fn name(&self) -> &'static str {
        "memory"
    }

    async fn create_collection(&self, collection: &Collection) -> Result<()> {
        let mut table = self.0.write().map_err(|_| VectorError::Unavailable)?;
        let existing = table
            .entry(collection.name.clone())
            .or_insert_with(|| Table {
                dimension: collection.dimension,
                metric: collection.metric.unwrap_or_default(),
                records: IndexMap::new(),
            });
        if existing.dimension != collection.dimension {
            return Err(VectorError::DimensionConflict);
        }
        Ok(())
    }

    async fn delete_collection(&self, name: &str) -> Result<()> {
        self.0
            .write()
            .map_err(|_| VectorError::Unavailable)?
            .remove(name);
        Ok(())
    }

    async fn list_collections(&self) -> Result<Vec<String>> {
        let mut names = self
            .0
            .read()
            .map_err(|_| VectorError::Unavailable)?
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        names.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        Ok(names)
    }

    async fn upsert(&self, name: &str, records: &[Record]) -> Result<()> {
        let mut collections = self.0.write().map_err(|_| VectorError::Unavailable)?;
        let collection = collections.get_mut(name).ok_or(VectorError::NotFound)?;
        for record in records {
            record.embedding.validate_dimension(collection.dimension)?;
        }
        for record in records {
            collection.records.insert(record.id.clone(), record.clone());
        }
        Ok(())
    }

    async fn query(&self, name: &str, query: &Query) -> Result<Vec<Match>> {
        let collections = self.0.read().map_err(|_| VectorError::Unavailable)?;
        let table = collections.get(name).ok_or(VectorError::NotFound)?;
        query.embedding.validate_dimension(table.dimension)?;
        let mut results = table
            .records
            .values()
            .filter(|record| query.filters.iter().all(|filter| matches(record, filter)))
            .filter_map(|record| {
                let score = similarity(
                    query.embedding.as_slice(),
                    record.embedding.as_slice(),
                    table.metric,
                );
                query
                    .min_score
                    .is_none_or(|minimum| score >= minimum)
                    .then_some((record, score))
            })
            .collect::<Vec<_>>();
        results.sort_by(|(_, first), (_, second)| {
            second.partial_cmp(first).unwrap_or(Ordering::Equal)
        });
        Ok(results
            .into_iter()
            .take(query.top_k.get())
            .map(|(record, score)| Match {
                record: record.clone(),
                score,
            })
            .collect())
    }

    async fn fetch(&self, name: &str, ids: &[String]) -> Result<Vec<Record>> {
        let collections = self.0.read().map_err(|_| VectorError::Unavailable)?;
        let Some(collection) = collections.get(name) else {
            return Ok(Vec::new());
        };
        Ok(ids
            .iter()
            .filter_map(|id| collection.records.get(id).cloned())
            .collect())
    }

    async fn delete(&self, name: &str, ids: &[String]) -> Result<()> {
        let mut collections = self.0.write().map_err(|_| VectorError::Unavailable)?;
        if let Some(collection) = collections.get_mut(name) {
            for id in ids {
                collection.records.shift_remove(id);
            }
        }
        Ok(())
    }
}

fn similarity(query: &[f32], vector: &[f32], metric: Metric) -> f64 {
    match metric {
        Metric::InnerProduct => dot(query, vector),
        Metric::Cosine => {
            let magnitude = dot(query, query).sqrt() * dot(vector, vector).sqrt();
            let cosine = if magnitude == 0.0 {
                0.0
            } else {
                dot(query, vector) / magnitude
            };
            (cosine + 1.0) / 2.0
        }
        Metric::Euclidean => {
            let distance = query
                .iter()
                .zip(vector)
                .map(|(&left, &right)| {
                    let difference = f64::from(left) - f64::from(right);
                    difference * difference
                })
                .sum::<f64>()
                .sqrt();
            1.0 / (1.0 + distance)
        }
    }
}

fn dot(left: &[f32], right: &[f32]) -> f64 {
    left.iter()
        .zip(right)
        .map(|(&left, &right)| f64::from(left) * f64::from(right))
        .sum()
}

fn matches(record: &Record, filter: &Filter) -> bool {
    let Some(value) = record.metadata.get(&filter.field) else {
        return false;
    };
    match &filter.condition {
        Condition::Eq(expected) => equal(value, expected),
        Condition::Ne(expected) => !equal(value, expected),
        Condition::Gt(expected) => numeric(value, expected, |left, right| left > right),
        Condition::Gte(expected) => numeric(value, expected, |left, right| left >= right),
        Condition::Lt(expected) => numeric(value, expected, |left, right| left < right),
        Condition::Lte(expected) => numeric(value, expected, |left, right| left <= right),
        Condition::In(Membership::Numbers(values)) => values
            .iter()
            .any(|expected| numeric(value, expected, |left, right| left == right)),
        Condition::In(Membership::Text(values)) => value
            .as_str()
            .is_some_and(|text| values.iter().any(|expected| expected == text)),
        Condition::In(Membership::Mixed(values)) => values.iter().any(|expected| match expected {
            MembershipValue::Number(expected) => {
                numeric(value, expected, |left, right| left == right)
            }
            MembershipValue::Text(expected) => value.as_str() == Some(expected),
        }),
    }
}

fn equal(value: &Value, expected: &Scalar) -> bool {
    match expected {
        Scalar::Boolean(expected) => value.as_bool() == Some(*expected),
        Scalar::Number(expected) => numeric(value, expected, |left, right| left == right),
        Scalar::Text(expected) => value.as_str() == Some(expected),
    }
}

fn numeric(value: &Value, expected: &Number, compare: impl FnOnce(f64, f64) -> bool) -> bool {
    value
        .as_f64()
        .zip(expected.as_f64())
        .is_some_and(|(left, right)| compare(left, right))
}
