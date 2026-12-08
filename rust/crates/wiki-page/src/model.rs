use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Page {
    pub id: Uuid,
    pub space_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub slug: String,
    pub title: String,
    pub body: String,
    pub position: i32,
    pub is_published: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Space {
    pub id: Uuid,
    pub owner_id: Uuid,
    #[serde(default)]
    pub is_public: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<String>,
}

impl Space {
    pub fn can_read(&self, viewer: Uuid) -> bool {
        self.is_public || self.owner_id == viewer
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Breadcrumb {
    pub id: Uuid,
    pub slug: String,
    pub title: String,
}

impl From<Page> for Breadcrumb {
    fn from(page: Page) -> Self {
        Self {
            id: page.id,
            slug: page.slug,
            title: page.title,
        }
    }
}

#[derive(Deserialize)]
pub struct Create {
    pub space_id: Uuid,
    pub parent_id: Option<Uuid>,
    #[serde(default, deserialize_with = "present")]
    pub slug: Option<String>,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub position: i32,
    #[serde(default)]
    pub is_published: bool,
}

#[derive(Default, Deserialize)]
pub struct Update {
    #[serde(default, deserialize_with = "present")]
    pub parent_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "present")]
    pub slug: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub body: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub position: Option<i32>,
    #[serde(default, deserialize_with = "present")]
    pub is_published: Option<bool>,
}

#[derive(Default)]
pub struct Filter {
    pub parent_id: Option<Option<Uuid>>,
    pub is_published: Option<bool>,
}

fn present<'de, D, T>(decoder: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(decoder).map(Some)
}
