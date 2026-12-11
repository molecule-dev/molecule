use molecule_api::database::{Database, DatabaseError, Parameter, SqlDialect};

const STATEMENTS: [&str; 4] = [
    "CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY NOT NULL, user_id UUID NOT NULL, type TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, read BOOLEAN NOT NULL DEFAULT false,
        data JSONB, channels JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )",
    "CREATE INDEX IF NOT EXISTS notifications_user_id_idx ON notifications (user_id)",
    "CREATE INDEX IF NOT EXISTS notifications_user_id_read_idx ON notifications (user_id, read)",
    "CREATE TABLE IF NOT EXISTS notification_preferences (
        id UUID PRIMARY KEY NOT NULL, user_id UUID UNIQUE NOT NULL,
        email BOOLEAN NOT NULL DEFAULT true, push BOOLEAN NOT NULL DEFAULT true,
        sms BOOLEAN NOT NULL DEFAULT false, channels JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )",
];

pub(super) async fn ensure(database: &dyn Database) -> Result<(), DatabaseError> {
    if !database.supports_interactive_transactions() {
        for sql in STATEMENTS {
            database.schema_query("notification-center", sql).await?;
        }
        return Ok(());
    }
    let mut transaction = database.begin_schema("notification-center").await?;
    for sql in STATEMENTS {
        transaction.query(sql, &[]).await?;
    }
    if database.sql_dialect() == SqlDialect::Postgres {
        // Published providers omit the timestamps on some inserts. Earlier Rust
        // schemas required both and provided no defaults.
        for table in ["notifications", "notification_preferences"] {
            for column in ["created_at", "updated_at"] {
                let missing = transaction
                    .query(
                        "SELECT 1 FROM pg_catalog.pg_attribute
                         WHERE attrelid = pg_catalog.to_regclass($1) AND attname = $2
                         AND NOT atthasdef AND NOT attisdropped",
                        &[Parameter::Text(table), Parameter::Text(column)],
                    )
                    .await?;
                if !missing.rows.is_empty() {
                    transaction
                        .query(
                            &format!("ALTER TABLE {table} ALTER COLUMN {column} SET DEFAULT CURRENT_TIMESTAMP"),
                            &[],
                        )
                        .await?;
                }
            }
        }
    }
    transaction.commit().await
}
