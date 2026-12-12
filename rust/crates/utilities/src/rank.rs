//! Vote and recency ranking algorithms with an explicit reference clock.

use std::fmt;

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};

const DEFAULT_GRAVITY: f64 = 1.8;

/// A timestamp from a data model or a wire-format ranking request.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Timestamp {
    Date(DateTime<Utc>),
    Text(String),
    EpochMilliseconds(f64),
}

/// A vote tally and the creation time used for time-dependent rankings.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub ups: u64,
    pub downs: u64,
    pub created_at: Timestamp,
}

/// Reference time and optional exponent used for age decay.
#[derive(Debug, Deserialize, Serialize)]
pub struct Context {
    pub now: Timestamp,
    pub gravity: Option<f64>,
}

/// Available ranking algorithms.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Algorithm {
    Hn,
    RedditHot,
    RedditBest,
    RedditControversial,
    Recency,
    Score,
}

/// Rank calculation errors for invalid timestamps or gravity.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RankError {
    InvalidTimestamp,
    InvalidGravity,
}

impl fmt::Display for RankError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidTimestamp => "invalid rank timestamp",
            Self::InvalidGravity => "invalid rank gravity",
        })
    }
}

impl std::error::Error for RankError {}

/// Dispatch to the selected algorithm.
pub fn score(algorithm: Algorithm, item: &Item, context: &Context) -> Result<f64, RankError> {
    match algorithm {
        Algorithm::Hn => hn_score(item, context),
        Algorithm::RedditHot => reddit_hot_score(item, context),
        Algorithm::RedditBest => Ok(reddit_best_score(item)),
        Algorithm::RedditControversial => Ok(reddit_controversial_score(item)),
        Algorithm::Recency => recency_score(item, context),
        Algorithm::Score => Ok(pure_score(item)),
    }
}

/// Hacker News score with age decay and zero-clamped net votes.
pub fn hn_score(item: &Item, context: &Context) -> Result<f64, RankError> {
    Ok((pure_score(item).max(0.0) - 1.0) / decay(item, context)?)
}

/// Signed log votes plus the Reddit hot score's age adjustment.
pub fn reddit_hot_score(item: &Item, context: &Context) -> Result<f64, RankError> {
    let net = pure_score(item);
    let age = (to_epoch_ms(&context.now)? - to_epoch_ms(&item.created_at)?) / 1000.0;
    Ok(f64::from(sign(net)) * net.abs().max(1.0).log10() - age / 45_000.0)
}

/// Wilson lower confidence bound of the upvote proportion.
pub fn reddit_best_score(item: &Item) -> f64 {
    let total = item.ups as f64 + item.downs as f64;
    if total == 0.0 {
        return 0.0;
    }
    let z = 1.2815515655446_f64;
    let positive = item.ups as f64 / total;
    let adjusted = positive + z * z / (2.0 * total);
    let spread = z * ((positive * (1.0 - positive) + z * z / (4.0 * total)) / total).sqrt();
    ((adjusted - spread) / (1.0 + z * z / total)).max(0.0)
}

/// Vote volume weighted by the balance between upvotes and downvotes.
pub fn reddit_controversial_score(item: &Item) -> f64 {
    if item.ups == 0 || item.downs == 0 {
        return 0.0;
    }
    let total = item.ups as f64 + item.downs as f64;
    total * (item.ups.min(item.downs) as f64 / item.ups.max(item.downs) as f64)
}

/// Rank by age without considering votes.
pub fn recency_score(item: &Item, context: &Context) -> Result<f64, RankError> {
    Ok(1.0 / decay(item, context)?)
}

/// Subtract downvotes from upvotes.
pub fn pure_score(item: &Item) -> f64 {
    item.ups as f64 - item.downs as f64
}

/// Convert supported timestamp representations to epoch milliseconds.
pub fn to_epoch_ms(timestamp: &Timestamp) -> Result<f64, RankError> {
    let value = match timestamp {
        Timestamp::Date(date) => date.timestamp_millis() as f64,
        Timestamp::EpochMilliseconds(value) => *value,
        Timestamp::Text(text) => {
            let date = DateTime::parse_from_rfc3339(text)
                .or_else(|_| DateTime::parse_from_rfc2822(text))
                .map(|date| date.with_timezone(&Utc))
                .or_else(|_| {
                    NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f")
                        .map(|date| date.and_utc())
                })
                .or_else(|_| {
                    NaiveDate::parse_from_str(text, "%Y-%m-%d")
                        .map(|date| date.and_hms_opt(0, 0, 0).expect("valid midnight").and_utc())
                })
                .map_err(|_| RankError::InvalidTimestamp)?;
            date.timestamp_millis() as f64
        }
    };
    if !value.is_finite() {
        return Err(RankError::InvalidTimestamp);
    }
    Ok(value)
}

/// Calculate elapsed hours between two epoch millisecond values.
pub fn hours_between(then: f64, now: f64) -> f64 {
    (now - then) / 3_600_000.0
}

/// Represent the sign as an integer, treating negative zero as zero.
pub fn sign(value: f64) -> i8 {
    if value > 0.0 {
        1
    } else if value < 0.0 {
        -1
    } else {
        0
    }
}

fn decay(item: &Item, context: &Context) -> Result<f64, RankError> {
    let exponent = context.gravity.unwrap_or(DEFAULT_GRAVITY);
    if !exponent.is_finite() {
        return Err(RankError::InvalidGravity);
    }
    let age = hours_between(to_epoch_ms(&item.created_at)?, to_epoch_ms(&context.now)?).max(0.0);
    Ok((age + 2.0).powf(exponent))
}
