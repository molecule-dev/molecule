use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize, Serializer};
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: Uuid,
    pub username: String,
    pub email: Option<String>,
    pub name: Option<String>,
    #[serde(serialize_with = "serialize_timestamp")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "serialize_timestamp")]
    pub updated_at: DateTime<Utc>,
}

impl Default for User {
    fn default() -> Self {
        let now = fixture_time();
        Self {
            id: Uuid::new_v4(),
            username: format!("rust-user-{}", Uuid::new_v4().simple()),
            email: Some(random_email()),
            name: None,
            created_at: now,
            updated_at: now,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: Uuid,
    pub user_id: Uuid,
    pub platform: String,
    #[serde(serialize_with = "serialize_timestamp")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "serialize_timestamp")]
    pub updated_at: DateTime<Utc>,
}

impl Default for Device {
    fn default() -> Self {
        let now = fixture_time();
        Self {
            id: Uuid::new_v4(),
            user_id: Uuid::new_v4(),
            platform: "web".to_owned(),
            created_at: now,
            updated_at: now,
        }
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub user_id: Uuid,
    pub device_id: Uuid,
    pub token: String,
    #[serde(serialize_with = "serialize_timestamp")]
    pub expires_at: DateTime<Utc>,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            user_id: Uuid::new_v4(),
            device_id: Uuid::new_v4(),
            token: format!("rust-test-token-{}", Uuid::new_v4().simple()),
            expires_at: fixture_time() + Duration::days(7),
        }
    }
}

fn fixture_time() -> DateTime<Utc> {
    DateTime::from_timestamp_millis(Utc::now().timestamp_millis())
        .expect("the current UTC timestamp is representable in milliseconds")
}

fn serialize_timestamp<S: Serializer>(
    timestamp: &DateTime<Utc>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let precision = if timestamp.timestamp_subsec_nanos() % 1_000_000 == 0 {
        SecondsFormat::Millis
    } else {
        SecondsFormat::AutoSi
    };
    serializer.serialize_str(&timestamp.to_rfc3339_opts(precision, true))
}

pub fn create_many<T>(count: usize, factory: impl FnMut(usize) -> T) -> Vec<T> {
    (0..count).map(factory).collect()
}

pub fn random_email() -> String {
    format!("rust-{}@test.molecule.dev", random_string(8))
}

/// Generate a random version-4 identifier for a test fixture.
pub fn random_uuid() -> Uuid {
    Uuid::new_v4()
}

pub fn random_string(length: usize) -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut output = String::with_capacity(length);
    let mut random = [0; 64];
    while output.len() < length {
        getrandom::fill(&mut random).expect("test fixture randomness is available");
        for value in random {
            if value >= 248 {
                continue;
            }
            output.push(ALPHABET[usize::from(value) % ALPHABET.len()] as char);
            if output.len() == length {
                break;
            }
        }
    }
    output
}
