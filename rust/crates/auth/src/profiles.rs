//! Public user profiles loaded once for a collection, and user-resource secret definitions.

use std::collections::{HashMap, HashSet};

use molecule_api::{
    database::{Database, DatabaseError, ErrorKind, Parameter},
    secrets::{Definition, Definitions},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::store::{AccountColumns, AccountId, identifier, text};

/// User columns safe to display beside public content. Account, OAuth, plan, and credential fields are excluded.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicProfile {
    pub id: Uuid,
    pub username: Option<String>,
    pub name: Option<String>,
    pub bio: Option<String>,
    pub avatar: Option<String>,
}

/// Load public profiles for a collection of user ids in one database query against the `users` table.
///
/// Repeated ids are deduplicated; missing users are omitted; an empty input performs no database I/O.
pub async fn get_public_profiles(
    database: &dyn Database,
    user_ids: &[Uuid],
) -> Result<HashMap<Uuid, PublicProfile>, DatabaseError> {
    get_public_profiles_in(database, "users", user_ids).await
}

/// Load public profiles for a collection of user ids in one database query against a custom users table.
pub async fn get_public_profiles_in(
    database: &dyn Database,
    table_name: &str,
    user_ids: &[Uuid],
) -> Result<HashMap<Uuid, PublicProfile>, DatabaseError> {
    let mut seen = HashSet::with_capacity(user_ids.len());
    let ids: Vec<AccountId> = user_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .map(AccountId::new)
        .collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    if !is_safe_identifier(table_name) {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
    }
    let columns = AccountColumns::detect(database).await?;
    let placeholders: Vec<String> = (1..=ids.len()).map(|index| format!("${index}")).collect();
    let sql = format!(
        r#"SELECT id, username, name, bio, avatar FROM "{table_name}" WHERE id IN ({})"#,
        placeholders.join(", ")
    );
    let params: Vec<Parameter<'_>> = ids.iter().map(|id| columns.id(id)).collect();
    let result = database.query(&sql, &params).await?;
    let mut profiles = HashMap::with_capacity(result.rows.len());
    for row in &result.rows {
        let id = identifier(row, "id")?;
        profiles.insert(
            id,
            PublicProfile {
                id,
                username: text(row, "username"),
                name: text(row, "name"),
                bio: text(row, "bio"),
                avatar: text(row, "avatar"),
            },
        );
    }
    Ok(profiles)
}

/// Register the user resource's secret definitions (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`).
pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many([
        Definition::required(
            "JWT_PRIVATE_KEY",
            "JWT signing key (RSA private) — RSA private key (PEM) for signing JWTs. Required when NODE_ENV=production (fails fast if unset); in development, @molecule/api-jwt self-generates key files on first boot. Auto-generated at scaffold — no manual setup needed.",
        ),
        Definition::required(
            "JWT_PUBLIC_KEY",
            "JWT verification key (RSA public) — RSA public key (PEM) matching JWT_PRIVATE_KEY. Auto-generated at scaffold — no manual setup needed.",
        ),
    ]);
}

fn is_safe_identifier(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}
