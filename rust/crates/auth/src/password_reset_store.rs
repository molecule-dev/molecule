use molecule_api::database::{Database, DatabaseError, Parameter, Transaction};
use uuid::Uuid;

use super::{AccountColumns, AccountId, AccountTimestamp, Store, identifier};

pub(super) async fn initialize(database: &dyn Database) -> Result<(), DatabaseError> {
    database
        .schema_query(
            "auth",
            r#"CREATE UNIQUE INDEX IF NOT EXISTS users_password_reset_token
               ON "usersSecrets" ("passwordResetToken") WHERE "passwordResetToken" IS NOT NULL"#,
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
        let at = AccountTimestamp::now();
        let result = self
            .database
            .query(
                r#"UPDATE "usersSecrets" SET "passwordResetToken" = $2, "passwordResetTokenAt" = $3
                   WHERE id = (SELECT id FROM users WHERE email = $1) RETURNING id"#,
                &[
                    Parameter::Text(email),
                    Parameter::Text(digest),
                    self.columns.timestamp(&at),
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
        let user = AccountId::new(reset.id);
        let mut tx = self.database.begin().await?;
        self.columns.lock_devices(tx.as_mut(), &user).await?;
        let updated = tx
            .query(
                r#"UPDATE "usersSecrets" SET "passwordHash" = $4,
                   "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
                   WHERE id = $1 AND "passwordResetToken" = $2 AND "passwordResetTokenAt" = $3
                   RETURNING id"#,
                &[
                    self.columns.id(&user),
                    Parameter::Text(&reset.digest),
                    self.columns.stored_timestamp(&reset.issued_at)?,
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
            &[self.columns.id(&user)],
        )
        .await?;
        tx.commit().await?;
        self.notify_revoked(super::DeviceRevocation::User(reset.id));
        Ok(true)
    }
}

pub(super) async fn spend_reset_token(
    transaction: &mut dyn Transaction,
    columns: AccountColumns,
    reset: &ResetCredential,
) -> Result<bool, DatabaseError> {
    let user = AccountId::new(reset.id);
    let result = transaction
        .query(
            r#"UPDATE "usersSecrets" SET "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
               WHERE id = $1 AND "passwordResetToken" = $2 AND "passwordResetTokenAt" = $3
               RETURNING id"#,
            &[
                columns.id(&user),
                Parameter::Text(&reset.digest),
                columns.stored_timestamp(&reset.issued_at)?,
            ],
        )
        .await?;
    Ok(!result.rows.is_empty())
}
