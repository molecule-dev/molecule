//! Audit bonds for the portable database and local NDJSON files.

mod database;
mod file;

pub use database::DatabaseAudit;
pub use file::{FileAudit, FileOptions};

use std::{borrow::Cow, num::NonZeroU32};

use chrono::{SecondsFormat, Utc};
use molecule_api::audit::{
    AuditEntry, AuditError, AuditQuery, AuditRecord, ExportFormat, PaginatedResult,
};
use uuid::Uuid;

fn make_record(entry: AuditEntry) -> AuditRecord {
    // Both TypeScript formats persist JavaScript-compatible millisecond timestamps.
    let timestamp = chrono::DateTime::from_timestamp_millis(Utc::now().timestamp_millis())
        .expect("current time is representable");
    AuditRecord {
        id: Uuid::new_v4().to_string(),
        timestamp,
        entry,
    }
}

#[derive(Clone, Copy)]
struct Pagination {
    page: NonZeroU32,
    per_page: NonZeroU32,
}

impl Pagination {
    fn from(query: &AuditQuery) -> Self {
        Self {
            page: query.page.unwrap_or(NonZeroU32::MIN),
            per_page: query.per_page.unwrap_or(NonZeroU32::new(20).unwrap()),
        }
    }

    fn offset(self) -> u64 {
        u64::from(self.page.get() - 1) * u64::from(self.per_page.get())
    }

    fn result(self, data: Vec<AuditRecord>, total: u64) -> PaginatedResult<AuditRecord> {
        PaginatedResult {
            data,
            total,
            page: self.page,
            per_page: self.per_page,
            total_pages: total.div_ceil(u64::from(self.per_page.get())),
        }
    }
}

fn filtered(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

fn export(records: &[AuditRecord], format: ExportFormat) -> Result<Vec<u8>, AuditError> {
    if format == ExportFormat::Json {
        return serde_json::to_vec_pretty(records).map_err(|_| AuditError::CorruptRecord);
    }

    let mut csv =
        String::from("id,actor,action,resource,resourceId,details,ip,userAgent,timestamp");
    for record in records {
        let entry = &record.entry;
        let details = entry.details.as_ref().map_or_else(String::new, |details| {
            serde_json::to_string(details).expect("JSON values can always be serialized")
        });
        let timestamp = record
            .timestamp
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        csv.push('\n');
        let row = [
            record.id.as_str(),
            &entry.actor,
            &entry.action,
            &entry.resource,
            entry.resource_id.as_deref().unwrap_or_default(),
            &details,
            entry.ip.as_deref().unwrap_or_default(),
            entry.user_agent.as_deref().unwrap_or_default(),
            &timestamp,
        ];
        for (index, field) in row.into_iter().enumerate() {
            if index > 0 {
                csv.push(',');
            }
            csv.push_str(&csv_field(field));
        }
    }
    Ok(csv.into_bytes())
}

fn csv_field(value: &str) -> Cow<'_, str> {
    // Keep imported audit data inert when somebody opens the CSV in a spreadsheet.
    let value = if value.starts_with(['\t', '\r'])
        || value.trim_start().starts_with(['=', '+', '-', '@'])
    {
        Cow::Owned(format!("'{value}"))
    } else {
        Cow::Borrowed(value)
    };
    if value.contains(['"', ',', '\n', '\r']) {
        Cow::Owned(format!("\"{}\"", value.replace('"', "\"\"")))
    } else {
        value
    }
}
