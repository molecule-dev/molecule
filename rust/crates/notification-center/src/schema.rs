use molecule_api::database::{Database, DatabaseError};

const STATEMENTS: [&str; 4] = [
    "CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY NOT NULL, user_id UUID NOT NULL, type TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, read BOOLEAN NOT NULL DEFAULT false,
        data JSONB, channels JSONB, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS notifications_user_id_idx ON notifications (user_id)",
    "CREATE INDEX IF NOT EXISTS notifications_user_id_read_idx ON notifications (user_id, read)",
    "CREATE TABLE IF NOT EXISTS notification_preferences (
        id UUID PRIMARY KEY NOT NULL, user_id UUID UNIQUE NOT NULL,
        email BOOLEAN NOT NULL DEFAULT true, push BOOLEAN NOT NULL DEFAULT true,
        sms BOOLEAN NOT NULL DEFAULT false, channels JSONB,
        created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
    )",
];

pub(super) async fn ensure(database: &dyn Database) -> Result<(), DatabaseError> {
    for sql in STATEMENTS {
        database.query(sql, &[]).await?;
    }
    Ok(())
}
