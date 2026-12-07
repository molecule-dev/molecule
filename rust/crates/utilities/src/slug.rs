//! URL slug normalization and collision-aware selection.

use std::fmt;
use std::future::Future;
use std::sync::Mutex;

use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{DatabaseError, Parameter, Row};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
use uuid::Uuid;

/// Slug separator and maximum UTF-16 length of the base.
pub struct Options<'a> {
    pub separator: &'a str,
    pub max_length: usize,
}

impl Default for Options<'_> {
    fn default() -> Self {
        Self {
            separator: "-",
            max_length: 80,
        }
    }
}

/// Collision rules and the fallback for a title without letters or digits.
pub struct UniqueOptions<'a> {
    pub formatting: Options<'a>,
    pub max_numbered: u32,
    pub always_suffix: bool,
    pub fallback: &'a str,
}

impl Default for UniqueOptions<'_> {
    fn default() -> Self {
        Self {
            formatting: Options::default(),
            max_numbered: 20,
            always_suffix: false,
            fallback: "item",
        }
    }
}

/// Lookup failures and exhaustion of collision retries.
#[derive(Debug)]
pub enum UniqueError<E> {
    Lookup(E),
    Exhausted,
}

impl<E: fmt::Display> fmt::Display for UniqueError<E> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Lookup(error) => write!(formatter, "slug lookup failed ({error})"),
            Self::Exhausted => formatter.write_str("every slug candidate was taken"),
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for UniqueError<E> {}

/// Convert a title into a lowercase slug with compatibility and accent folding.
pub fn slugify(text: &str, options: &Options<'_>) -> String {
    let mut folded = String::new();
    for character in text
        .nfkd()
        .filter(|&value| !is_combining_mark(value))
        .flat_map(char::to_lowercase)
    {
        match character {
            'ß' => folded.push_str("ss"),
            'æ' => folded.push_str("ae"),
            'œ' => folded.push_str("oe"),
            'ø' => folded.push('o'),
            'đ' | 'ð' => folded.push('d'),
            'þ' => folded.push_str("th"),
            'ł' => folded.push('l'),
            'ı' => folded.push('i'),
            value => folded.push(value),
        }
    }
    let mut slug = folded
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(options.separator);
    if slug.encode_utf16().count() > options.max_length {
        let mut length = 0;
        let boundary = slug
            .char_indices()
            .find_map(|(index, character)| {
                length += character.len_utf16();
                (length > options.max_length).then_some(index)
            })
            .unwrap_or(slug.len());
        slug.truncate(boundary);
        if let Some(position) = slug.rfind(options.separator) {
            if slug[..position].encode_utf16().count() >= options.max_length.div_ceil(2) {
                slug.truncate(position);
            }
        }
    }
    if options.separator.is_empty() {
        return String::new();
    }
    if slug.ends_with(options.separator) {
        slug.truncate(slug.len() - options.separator.len());
    }
    slug
}

/// Select a free slug with numbered retries followed by random suffixes.
/// A persistent store should enforce uniqueness when inserting the chosen slug.
pub async fn unique_slug<F, Fut, E>(
    text: &str,
    options: &UniqueOptions<'_>,
    mut taken: F,
) -> Result<String, UniqueError<E>>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<bool, E>>,
{
    let normalized = slugify(text, &options.formatting);
    let base = if !normalized.is_empty() {
        normalized.as_str()
    } else if !options.fallback.is_empty() {
        options.fallback
    } else {
        "item"
    };
    let separator = options.formatting.separator;
    if options.always_suffix {
        for _ in 0..5 {
            let candidate = format!("{base}{separator}{}", suffix(6));
            if !taken(candidate.clone())
                .await
                .map_err(UniqueError::Lookup)?
            {
                return Ok(candidate);
            }
        }
    } else {
        if !taken(base.to_owned()).await.map_err(UniqueError::Lookup)? {
            return Ok(base.to_owned());
        }
        for index in 2..=options.max_numbered {
            let candidate = format!("{base}{separator}{index}");
            if !taken(candidate.clone())
                .await
                .map_err(UniqueError::Lookup)?
            {
                return Ok(candidate);
            }
        }
    }
    for _ in 0..10 {
        let candidate = format!("{base}{separator}{}", suffix(12));
        if !taken(candidate.clone())
            .await
            .map_err(UniqueError::Lookup)?
        {
            return Ok(candidate);
        }
    }
    Err(UniqueError::Exhausted)
}

/// Insert the first available slug, letting the database resolve concurrent claims.
/// The table has a unique constraint on the slug column.
pub async fn insert_with_slug(
    store: &DataStore<'_>,
    table: &Identifier,
    column: &Identifier,
    text: &str,
    options: &UniqueOptions<'_>,
    fields: &[(Identifier, Parameter<'_>)],
) -> Result<Row, UniqueError<DatabaseError>> {
    let inserted = Mutex::new(None);
    unique_slug(text, options, |candidate| {
        let inserted = &inserted;
        async move {
            let mut fields = fields.to_vec();
            fields.push((column.clone(), Parameter::Text(&candidate)));
            let row = store
                .create(table, &fields, std::slice::from_ref(column))
                .await?;
            let taken = row.is_none();
            *inserted.lock().expect("slug insert result lock") = row;
            Ok(taken)
        }
    })
    .await?;
    inserted
        .into_inner()
        .expect("slug insert result lock")
        .ok_or(UniqueError::Exhausted)
}

/// Find a slug through the typed data store while excluding a row being updated.
pub async fn unique_slug_in_table(
    store: &DataStore<'_>,
    table: &Identifier,
    column: &Identifier,
    text: &str,
    options: &UniqueOptions<'_>,
    exclude_id: Option<Parameter<'_>>,
) -> Result<String, UniqueError<DatabaseError>> {
    unique_slug(text, options, |candidate| async move {
        let mut filters = vec![Filter {
            column: column.clone(),
            comparison: Comparison::Equal(Parameter::Text(&candidate)),
        }];
        if let Some(id) = exclude_id {
            filters.push(Filter {
                column: Identifier::new("id").expect("valid identifier"),
                comparison: Comparison::NotEqual(id),
            });
        }
        Ok(store.find_one(table, &filters).await?.is_some())
    })
    .await
}

fn suffix(length: u32) -> String {
    let alphabet = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut value = Uuid::new_v4().as_u128();
    let mut result = String::with_capacity(length as usize);
    for _ in 0..length {
        result.push(char::from(alphabet[(value % 36) as usize]));
        value /= 36;
    }
    result
}
