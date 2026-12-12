use serde::{Deserialize, Deserializer, Serialize, de::Error};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Open,
    Closed,
    Locked,
    Archived,
}

impl Status {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Locked => "locked",
            Self::Archived => "archived",
        }
    }
}

pub const THREAD_STATUSES: &[Status] = &[
    Status::Open,
    Status::Closed,
    Status::Locked,
    Status::Archived,
];

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Sort {
    #[default]
    Recent,
    Top,
    Pinned,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Target {
    Thread,
    Reply,
}

impl Target {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Thread => "thread",
            Self::Reply => "reply",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Vote {
    Up,
    Down,
}

impl Vote {
    pub const fn value(self) -> i64 {
        match self {
            Self::Up => 1,
            Self::Down => -1,
        }
    }
}

impl<'de> Deserialize<'de> for Vote {
    fn deserialize<D: Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        let value = f64::deserialize(decoder)?;
        if value == 1.0 {
            Ok(Self::Up)
        } else if value == -1.0 {
            Ok(Self::Down)
        } else {
            Err(D::Error::custom("vote value must be 1 or -1"))
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ForumThread {
    pub id: Uuid,
    pub author_id: Uuid,
    pub category_id: Option<Uuid>,
    pub title: String,
    pub body: String,
    pub slug: String,
    pub status: Status,
    pub is_pinned: bool,
    pub vote_score: i64,
    pub reply_count: u64,
    pub view_count: u64,
    pub last_activity_at: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ForumReply {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub parent_reply_id: Option<Uuid>,
    pub author_id: Uuid,
    pub body: String,
    pub vote_score: i64,
    pub is_deleted: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ForumVote {
    pub id: Uuid,
    pub user_id: Uuid,
    pub target_type: Target,
    pub target_id: Uuid,
    pub value: i64,
    pub created_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct CreateThread {
    pub title: String,
    pub body: String,
    pub category_id: Option<Uuid>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct UpdateThread {
    #[serde(default, deserialize_with = "present")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub body: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub category_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "present")]
    pub status: Option<Status>,
    #[serde(default, deserialize_with = "present")]
    pub is_pinned: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct CreateReply {
    pub body: String,
    pub parent_reply_id: Option<Uuid>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Listing {
    pub data: Vec<ForumThread>,
    pub total: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Score {
    pub score: i64,
}

fn present<'de, D, T>(decoder: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(decoder).map(Some)
}
