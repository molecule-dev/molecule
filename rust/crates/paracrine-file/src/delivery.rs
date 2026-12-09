use chrono::{DateTime, Utc};
use molecule_api::paracrine::{AgentId, Error, Message, MessageId};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::{FileStore, corrupt, iso, message, record_receipt, unavailable};

const MAX_CLAIMS: u32 = 20;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ClaimOptions {
    pub since: Option<DateTime<Utc>>,
    pub limit: u32,
    pub lease_ms: u64,
}

impl Default for ClaimOptions {
    fn default() -> Self {
        Self {
            since: None,
            limit: 5,
            lease_ms: 30_000,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRef {
    pub message_id: MessageId,
    pub recipient_id: AgentId,
    pub claim_token: Uuid,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Claim {
    pub message: Message,
    #[serde(flatten)]
    pub reference: ClaimRef,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct ClaimPage {
    pub claims: Vec<Claim>,
    pub hidden: usize,
}

/// Files preserved outside active mailboxes by the legacy migration.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub unreadable_legacy_files: Vec<String>,
}

impl FileStore {
    /// Read pending direct and broadcast deliveries without changing their state.
    pub async fn pending(&self, recipient: &AgentId) -> Result<Vec<String>, Error> {
        self.register(recipient).await?;
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT message_id FROM deliveries WHERE recipient = ?1 AND state = 'pending'
             ORDER BY message_id",
        )
        .bind(recipient.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(unavailable)?;
        Ok(rows.into_iter().map(|id| format!("{id}.json")).collect())
    }

    /// Lease a bounded page of deliveries, giving direct messages priority over broadcasts.
    pub async fn claim_pending(
        &self,
        recipient: &AgentId,
        options: ClaimOptions,
    ) -> Result<ClaimPage, Error> {
        let maximum = options.limit.min(MAX_CLAIMS) as usize;
        let mut tx = self.write().await?;
        register(&mut tx, recipient).await?;
        if maximum == 0 {
            tx.commit().await.map_err(unavailable)?;
            return Ok(ClaimPage::default());
        }
        let now = Utc::now().timestamp_millis();
        let since = options
            .since
            .map_or(i64::MIN, |time| time.timestamp_millis());
        let stale = now.saturating_sub(i64::try_from(options.lease_ms).unwrap_or(i64::MAX));
        let selected = sqlx::query(include_str!("claim_candidates.sql"))
            .bind(recipient.as_str())
            .bind(since)
            .bind(stale)
            .bind((maximum + 1) as i64)
            .bind(maximum as i64)
            .fetch_all(&mut *tx)
            .await
            .map_err(unavailable)?;
        let candidates = selected
            .first()
            .map_or(Ok(0), |row| row.try_get::<u32, _>("candidates_seen"))
            .map_err(corrupt)? as usize;
        let mut claims = Vec::with_capacity(selected.len());
        for row in &selected {
            let message = message(row)?;
            let token = Uuid::new_v4();
            sqlx::query(
                "UPDATE deliveries SET state = 'claimed', claim_token = ?1, claimed_at = ?2
                 WHERE message_id = ?3 AND recipient = ?4",
            )
            .bind(token.to_string())
            .bind(now)
            .bind(message.id.as_str())
            .bind(recipient.as_str())
            .execute(&mut *tx)
            .await
            .map_err(unavailable)?;
            claims.push(Claim {
                reference: ClaimRef {
                    message_id: message.id.clone(),
                    recipient_id: recipient.clone(),
                    claim_token: token,
                },
                message,
            });
        }
        let hidden = candidates.saturating_sub(claims.len());
        tx.commit().await.map_err(unavailable)?;
        Ok(ClaimPage { claims, hidden })
    }

    /// Settle only claims owned by the supplied tokens and record each actual recipient.
    pub async fn acknowledge_claims(
        &self,
        claims: &[ClaimRef],
        _by: &AgentId,
    ) -> Result<(), Error> {
        let mut tx = self.write().await?;
        for claim in claims {
            if settle(&mut tx, claim, "acknowledged").await? {
                record_receipt(&mut tx, &claim.message_id, &claim.recipient_id, "delivery").await?;
            }
        }
        tx.commit().await.map_err(unavailable)
    }

    pub async fn release_claims(&self, claims: &[ClaimRef]) -> Result<(), Error> {
        let mut tx = self.write().await?;
        for claim in claims {
            settle(&mut tx, claim, "pending").await?;
        }
        tx.commit().await.map_err(unavailable)
    }

    /// List the paths already recorded by the store's legacy migration.
    pub async fn unreadable_legacy_files(&self) -> Result<Vec<String>, Error> {
        sqlx::query_scalar("SELECT path FROM legacy_unreadable ORDER BY path")
            .fetch_all(&self.pool)
            .await
            .map_err(unavailable)
    }

    /// Return diagnostics without reading or reopening the original legacy files.
    pub async fn status(&self) -> Result<FileStatus, Error> {
        let paths = self.unreadable_legacy_files().await?;
        Ok(FileStatus {
            unreadable_legacy_files: paths
                .into_iter()
                .map(|path| self.root.join(path).to_string_lossy().into_owned())
                .collect(),
        })
    }

    pub(crate) async fn register(&self, recipient: &AgentId) -> Result<(), Error> {
        let mut tx = self.write().await?;
        register(&mut tx, recipient).await?;
        tx.commit().await.map_err(unavailable)
    }
}

pub(super) async fn register(tx: &mut SqliteConnection, recipient: &AgentId) -> Result<(), Error> {
    let inserted = sqlx::query("INSERT OR IGNORE INTO recipients(id,registered_at) VALUES (?1,?2)")
        .bind(recipient.as_str())
        .bind(iso(Utc::now()))
        .execute(&mut *tx)
        .await
        .map_err(unavailable)?;
    if inserted.rows_affected() == 0 {
        return Ok(());
    }
    sqlx::query(
        "INSERT OR IGNORE INTO deliveries(message_id,recipient,state,sent_ms,selection_group)
         SELECT m.id,?1,
              CASE WHEN EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id
                                AND r.recipient = ?1) THEN 'acknowledged' ELSE 'pending' END,
              m.sent_ms,1 FROM messages m WHERE m.recipient = '*'",
    )
    .bind(recipient.as_str())
    .execute(tx)
    .await
    .map_err(unavailable)?;
    Ok(())
}

async fn settle(tx: &mut SqliteConnection, claim: &ClaimRef, state: &str) -> Result<bool, Error> {
    let updated = sqlx::query(
        "UPDATE deliveries SET state = ?1, claim_token = NULL, claimed_at = NULL
         WHERE message_id = ?2 AND recipient = ?3 AND state = 'claimed' AND claim_token = ?4",
    )
    .bind(state)
    .bind(claim.message_id.as_str())
    .bind(claim.recipient_id.as_str())
    .bind(claim.claim_token.to_string())
    .execute(tx)
    .await
    .map_err(unavailable)?;
    Ok(updated.rows_affected() == 1)
}
