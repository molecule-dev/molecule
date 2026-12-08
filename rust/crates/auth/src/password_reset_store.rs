use molecule_api::database::{Database, DatabaseError, Parameter, Transaction};
use uuid::Uuid;

use super::{Store, identifier, timestamp};

pub(super) async fn initialize(database: &dyn Database) -> Result<(), DatabaseError> {
    database
        .query(
            r#"CREATE INDEX IF NOT EXISTS users_password_reset_token
               ON "usersSecrets" ("passwordResetToken") WHERE "passwordResetToken" IS NOT NULL"#,
            &[],
        )
        .await?;
    Ok(())
}

pub(crate) struct ResetCredential {
    pub(crate) id: Uuid,
    pub(crate) issued_at: String,
    digest: String,
}

impl Store {
    pub(crate) async fn issue_password_reset(
        &self,
        email: &str,
        digest: &str,
    ) -> Result<bool, DatabaseError> {
        let at = timestamp();
        let result = self
            .database
            .query(
                r#"UPDATE "usersSecrets" SET "passwordResetToken" = $2, "passwordResetTokenAt" = $3
                   WHERE id = (SELECT id FROM users WHERE email = $1) RETURNING id"#,
                &[
                    Parameter::Text(email),
                    Parameter::Text(digest),
                    Parameter::Text(&at),
                ],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn find_password_reset(
        &self,
        digest: &str,
    ) -> Result<Option<ResetCredential>, DatabaseError> {
        let result = self
            .database
            .query(
                r#"SELECT id, "passwordResetTokenAt" FROM "usersSecrets"
                   WHERE "passwordResetToken" = $1 LIMIT 2"#,
                &[Parameter::Text(digest)],
            )
            .await?;
        let [row] = result.rows.as_slice() else {
            return Ok(None);
        };
        let Some(issued_at) = super::text(row, "passwordResetTokenAt") else {
            return Ok(None);
        };
        Ok(Some(ResetCredential {
            id: identifier(row, "id")?,
            issued_at,
            digest: digest.to_owned(),
        }))
    }

    pub(crate) async fn consume_password_reset(
        &self,
        reset: ResetCredential,
        password_hash: &str,
    ) -> Result<bool, DatabaseError> {
        let user = reset.id.to_string();
        let mut tx = self.database.begin().await?;
        let updated = tx
            .query(
                r#"UPDATE "usersSecrets" SET "passwordHash" = $4,
                   "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
                   WHERE id = $1 AND "passwordResetToken" = $2 AND "passwordResetTokenAt" = $3
                   RETURNING id"#,
                &[
                    Parameter::Text(&user),
                    Parameter::Text(&reset.digest),
                    Parameter::Text(&reset.issued_at),
                    Parameter::Text(password_hash),
                ],
            )
            .await?;
        if updated.rows.is_empty() {
            tx.rollback().await?;
            return Ok(false);
        }
        tx.query(
            r#"DELETE FROM devices WHERE "userId" = $1"#,
            &[Parameter::Text(&user)],
        )
        .await?;
        tx.commit().await?;
        self.notify_revoked(super::DeviceRevocation::User(reset.id));
        Ok(true)
    }
}

pub(super) async fn spend_reset_token(
    transaction: &mut dyn Transaction,
    reset: &ResetCredential,
) -> Result<bool, DatabaseError> {
    let user = reset.id.to_string();
    let result = transaction
        .query(
            r#"UPDATE "usersSecrets" SET "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
               WHERE id = $1 AND "passwordResetToken" = $2 AND "passwordResetTokenAt" = $3
               RETURNING id"#,
            &[
                Parameter::Text(&user),
                Parameter::Text(&reset.digest),
                Parameter::Text(&reset.issued_at),
            ],
        )
        .await?;
    Ok(!result.rows.is_empty())
}
