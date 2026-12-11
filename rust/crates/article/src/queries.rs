use std::fmt::Write;

use molecule_api::{
    database::{DatabaseError, Parameter},
    middleware::validation::is_javascript_whitespace,
};
use serde_json::json;
use uuid::Uuid;

use crate::{
    model::{ArticlePage, ListArticles, Status, StatusFilter, TagCount},
    store::{ArticlesStore, Dialect, Stored, count, text},
};

impl ArticlesStore {
    pub async fn list(&self, options: ListArticles) -> Result<ArticlePage, DatabaseError> {
        let limit = options.limit.clamp(1, 100);
        let offset = options.offset;
        let viewer = options.viewer.map(|viewer| viewer.to_string());
        let author = options
            .author_id
            .as_deref()
            .filter(|author| !author.is_empty());
        let is_owner = viewer
            .as_deref()
            .is_some_and(|viewer| author.is_none_or(|author| author == viewer));
        let (status, author) = match options.status {
            StatusFilter::Draft if is_owner => (Some(Status::Draft), viewer.as_deref()),
            StatusFilter::Draft => return Ok(empty(limit, offset)),
            StatusFilter::All if is_owner => (None, viewer.as_deref()),
            _ => (Some(Status::Published), author),
        };
        let tag = options.tag.as_deref().filter(|tag| !tag.is_empty());
        let favorited_by = options
            .favorited_by
            .as_deref()
            .filter(|user| !user.is_empty());
        if favorited_by.is_some() && !self.has_table("reactions").await? {
            return Ok(empty(limit, offset));
        }
        let search = options
            .q
            .as_deref()
            .map(|text| text.trim_matches(is_javascript_whitespace))
            .filter(|text| !text.is_empty());
        let search_ids = match (search, &self.search) {
            (Some(text), Some(provider)) => provider.matching_ids(text).await?,
            _ => None,
        };
        if search_ids.as_ref().is_some_and(|ids| ids.is_empty()) {
            return Ok(empty(limit, offset));
        }
        let ids = search_ids.map(|ids| json!(ids));
        let pattern = search.filter(|_| ids.is_none()).map(literal_pattern);
        let mut filter = Filter::default();
        if let Some(status) = status {
            filter.compare("a.status = ", Parameter::Text(status.as_str()), "");
        }
        if let Some(author) = author {
            filter.compare(
                r#"CAST(a."authorId" AS TEXT) = "#,
                Parameter::Text(author),
                "",
            );
        }
        if let Some(tag) = tag {
            filter.compare(
                r#"EXISTS (SELECT 1 FROM article_tags t WHERE t."articleId" = a.id AND t.tag = "#,
                Parameter::Text(tag),
                ")",
            );
        }
        if let Some(user) = favorited_by {
            filter.compare(
                r#"EXISTS (SELECT 1 FROM reactions r WHERE r."resourceType" = 'article' AND r.type = 'favorite'
                AND r."resourceId" = CAST(a.id AS TEXT) AND CAST(r."userId" AS TEXT) = "#,
                Parameter::Text(user), ")",
            );
        }
        if let Some(ids) = &ids {
            let predicate = match self.dialect {
                Dialect::Sqlite => "CAST(a.id AS TEXT) IN (SELECT value FROM json_each(",
                Dialect::Postgres => "CAST(a.id AS TEXT) IN (SELECT jsonb_array_elements_text(",
            };
            filter.compare(predicate, Parameter::Json(ids), "))");
        }
        if let Some(pattern) = &pattern {
            filter.search(pattern);
        }
        self.page(filter, limit, offset, options.viewer).await
    }

    pub async fn get_feed(
        &self,
        viewer: Uuid,
        limit: u32,
        offset: u32,
    ) -> Result<ArticlePage, DatabaseError> {
        let limit = limit.clamp(1, 100);
        if !self.has_table("follows").await? {
            return Ok(empty(limit, offset));
        }
        let mut filter = Filter::default();
        filter.compare(
            "a.status = ",
            Parameter::Text(Status::Published.as_str()),
            "",
        );
        filter.compare(
            r#"EXISTS (SELECT 1 FROM follows f WHERE f."targetType" = 'user'
            AND f."targetId" = CAST(a."authorId" AS TEXT) AND f."followerId" = "#,
            Parameter::Uuid(viewer),
            ")",
        );
        self.page(filter, limit, offset, Some(viewer)).await
    }

    pub async fn tags(&self, limit: Option<u32>) -> Result<Vec<TagCount>, DatabaseError> {
        let sql = r#"SELECT t.tag, COUNT(*) AS count FROM article_tags t
            INNER JOIN articles a ON a.id = t."articleId" WHERE a.status = 'published'
            GROUP BY t.tag ORDER BY count DESC, t.tag ASC"#;
        let rows = match limit {
            Some(limit) => {
                self.database
                    .query(
                        &format!("{sql} LIMIT $1"),
                        &[Parameter::Integer(i64::from(limit.max(1)))],
                    )
                    .await?
            }
            None => self.database.query(sql, &[]).await?,
        };
        rows.rows
            .into_iter()
            .map(|mut row| {
                Ok(TagCount {
                    tag: text(&mut row, "tag")?,
                    count: count(&mut row)?,
                })
            })
            .collect()
    }

    /// Return all published article tags ordered by count descending then tag ascending.
    pub async fn all_tags(&self) -> Result<Vec<TagCount>, DatabaseError> {
        self.tags(None).await
    }

    /// Return the top `limit` published article tags ordered by count descending then tag ascending.
    pub async fn popular_tags(&self, limit: u32) -> Result<Vec<TagCount>, DatabaseError> {
        self.tags(Some(limit)).await
    }

    async fn page(
        &self,
        filter: Filter<'_>,
        limit: u32,
        offset: u32,
        viewer: Option<Uuid>,
    ) -> Result<ArticlePage, DatabaseError> {
        let count_sql = format!(
            "SELECT COUNT(*) AS count FROM articles a{}",
            filter.condition
        );
        let mut list = filter.parameters.clone();
        list.push(Parameter::Integer(i64::from(limit)));
        list.push(Parameter::Integer(i64::from(offset)));
        let page_sql = format!(
            r#"SELECT a.* FROM articles a{} ORDER BY a."createdAt" DESC, a.id DESC LIMIT ${} OFFSET ${}"#,
            filter.condition,
            list.len() - 1,
            list.len()
        );
        let (rows, found) = tokio::try_join!(
            self.database.query(&page_sql, &list),
            self.database.query(&count_sql, &filter.parameters),
        )?;
        let total = found
            .rows
            .into_iter()
            .next()
            .map_or(Ok(0), |mut row| count(&mut row))?;
        let rows = rows
            .rows
            .into_iter()
            .map(Stored::parse)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ArticlePage {
            data: self.hydrate(rows, viewer).await?,
            total,
            limit,
            offset,
        })
    }
}

#[derive(Default)]
struct Filter<'a> {
    condition: String,
    parameters: Vec<Parameter<'a>>,
}

impl<'a> Filter<'a> {
    fn conjunction(&mut self) {
        self.condition.push_str(if self.condition.is_empty() {
            " WHERE "
        } else {
            " AND "
        });
    }

    fn compare(&mut self, left: &str, parameter: Parameter<'a>, right: &str) {
        self.conjunction();
        self.parameters.push(parameter);
        write!(self.condition, "{left}${}{right}", self.parameters.len())
            .expect("infallible string write");
    }

    fn search(&mut self, search: &'a str) {
        self.conjunction();
        self.condition.push('(');
        self.parameters.push(Parameter::Text(search));
        let slot = self.parameters.len();
        for (index, field) in ["title", "description", "body", "tagList"]
            .iter()
            .enumerate()
        {
            if index > 0 {
                self.condition.push_str(" OR ");
            }
            write!(
                self.condition,
                r#"LOWER(a."{field}") LIKE LOWER(${slot}) ESCAPE '\'"#
            )
            .expect("infallible string write");
        }
        self.condition.push(')');
    }
}

fn literal_pattern(value: &str) -> String {
    let mut pattern = String::from("%");
    for character in value.chars() {
        if matches!(character, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    pattern
}

fn empty(limit: u32, offset: u32) -> ArticlePage {
    ArticlePage {
        data: Vec::new(),
        total: 0,
        limit,
        offset,
    }
}
