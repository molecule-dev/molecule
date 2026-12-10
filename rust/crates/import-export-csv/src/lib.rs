//! Bounded CSV and JSON imports and portable table exports.

mod formats;
mod query;

use std::num::{NonZeroU32, NonZeroUsize};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use lru::LruCache;
use molecule_api::data_store::{DataStore, Identifier};
use molecule_api::database::{Database, DatabaseError, ErrorKind};
use molecule_api::import_export::{
    CsvInput, ExportQuery, ImportError, ImportExportError, ImportExportProvider, ImportJobState,
    ImportJobStatus, ImportOptions, ImportProgress, ImportResult, ImportRow,
};
use serde_json::Value;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::formats::{format_csv, parse_csv, spreadsheet};
use crate::query::{identifier, parameter};

pub struct Config {
    pub delimiter: char,
    pub default_batch_size: NonZeroU32,
    pub max_export_rows: NonZeroU32,
    pub max_import_bytes: usize,
    pub max_import_rows: usize,
    pub history_size: NonZeroUsize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            delimiter: ',',
            default_batch_size: NonZeroU32::new(1_000).expect("positive batch size"),
            max_export_rows: NonZeroU32::new(50_000).expect("positive export size"),
            max_import_bytes: 50 * 1024 * 1024,
            max_import_rows: 250_000,
            history_size: NonZeroUsize::new(1_024).expect("positive history size"),
        }
    }
}

pub struct CsvProvider {
    store: DataStore<'static>,
    config: Config,
    jobs: Mutex<LruCache<Uuid, ImportJobState>>,
}

impl CsvProvider {
    pub fn new(database: Arc<dyn Database>, config: Config) -> Result<Self, ImportExportError> {
        if matches!(config.delimiter, '"' | '\r' | '\n' | '\0') {
            return Err(ImportExportError::InvalidInput);
        }
        Ok(Self {
            store: DataStore::new(database),
            jobs: Mutex::new(LruCache::new(config.history_size)),
            config,
        })
    }

    fn set_job(&self, job: Uuid, state: ImportJobState) {
        self.jobs
            .lock()
            .expect("job history lock poisoned")
            .put(job, state);
    }

    async fn parse(&self, data: CsvInput<'_>) -> Result<Vec<ImportRow>, ImportExportError> {
        let limit = self.config.max_import_bytes;
        let oversized = ImportExportError::TooManyBytes(limit);
        let mut buffer = Vec::new();
        let bytes = match data {
            CsvInput::Bytes(bytes) => bytes,
            CsvInput::Reader(reader) => {
                let read_limit = u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1);
                reader
                    .take(read_limit)
                    .read_to_end(&mut buffer)
                    .await
                    .map_err(|_| ImportExportError::Unavailable)?;
                &buffer
            }
        };
        if bytes.len() > limit {
            return Err(oversized);
        }
        let text = String::from_utf8_lossy(bytes);
        parse_csv(
            text.trim_start_matches('\u{feff}'),
            self.config.delimiter,
            self.config.max_import_rows,
        )
    }

    async fn run_import(
        &self,
        job_id: Uuid,
        table: &str,
        rows: Result<Vec<ImportRow>, ImportExportError>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportError> {
        let result = match (identifier(table), rows) {
            (Ok(table), Ok(rows)) => Ok(self.import_rows(job_id, &table, rows, options).await),
            (Err(error), _) | (_, Err(error)) => Err(error),
        };
        let state = match &result {
            Ok(result) => ImportJobState::Completed {
                result: result.clone(),
            },
            Err(error) => ImportJobState::Failed {
                error: error.to_string(),
            },
        };
        self.set_job(job_id, state);
        result
    }

    async fn import_rows(
        &self,
        job_id: Uuid,
        table: &Identifier,
        rows: Vec<ImportRow>,
        options: ImportOptions<'_>,
    ) -> ImportResult {
        let batch = options
            .batch_size
            .unwrap_or(self.config.default_batch_size)
            .get() as usize;
        let total_rows = rows.len();
        let mut imported_rows = 0;
        let mut errors = Vec::new();

        for (index, row) in rows.into_iter().enumerate() {
            let row_index = index + 1;
            let row = if options.mapping.is_empty() {
                row
            } else {
                row.into_iter()
                    .map(|(key, value)| (options.mapping.get(&key).cloned().unwrap_or(key), value))
                    .collect()
            };
            if options.validate_row.is_none_or(|validate| validate(&row)) {
                match self.insert(table, &row).await {
                    Ok(()) => imported_rows += 1,
                    Err(error)
                        if options.skip_duplicates
                            && error.kind() == ErrorKind::UniqueViolation => {}
                    Err(error) => errors.push(ImportError {
                        row: row_index,
                        field: None,
                        message: error.to_string(),
                    }),
                }
            }
            if row_index % batch == 0 || row_index == total_rows {
                let percent =
                    (row_index as u128 * 100 + (total_rows as u128 / 2)) / total_rows as u128;
                let progress = ImportProgress {
                    processed: row_index,
                    total: total_rows,
                    percentage: percent as u8,
                };
                self.set_job(
                    job_id,
                    ImportJobState::Processing {
                        progress: Some(progress),
                    },
                );
                if let Some(on_progress) = options.on_progress {
                    on_progress(progress);
                }
            }
        }
        ImportResult {
            job_id,
            total_rows,
            imported_rows,
            skipped_rows: total_rows - imported_rows,
            errors,
        }
    }

    async fn insert(&self, table: &Identifier, row: &ImportRow) -> Result<(), DatabaseError> {
        let fields = row
            .iter()
            .map(|(key, value)| Ok((Identifier::new(key)?, parameter(value))))
            .collect::<Result<Vec<_>, DatabaseError>>()?;
        self.store.create(table, &fields, &[]).await?;
        Ok(())
    }
}

#[async_trait]
impl ImportExportProvider for CsvProvider {
    async fn import_csv(
        &self,
        table: &str,
        data: CsvInput<'_>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportError> {
        let job = Uuid::new_v4();
        self.set_job(job, ImportJobState::Processing { progress: None });
        self.run_import(job, table, self.parse(data).await, options)
            .await
    }

    async fn import_json(
        &self,
        table: &str,
        data: Vec<Value>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportError> {
        let job = Uuid::new_v4();
        self.set_job(job, ImportJobState::Processing { progress: None });
        let rows = if data.len() > self.config.max_import_rows {
            Err(ImportExportError::TooManyRows(self.config.max_import_rows))
        } else {
            Ok(data
                .into_iter()
                .map(|item| match item {
                    Value::Object(row) => row,
                    other => [("value".into(), other)].into_iter().collect(),
                })
                .collect())
        };
        self.run_import(job, table, rows, options).await
    }

    async fn export_csv(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<u8>, ImportExportError> {
        let page = self.load_page(table, &query).await?;
        Ok(format_csv(
            &page.rows,
            page.columns.as_deref(),
            self.config.delimiter,
        ))
    }

    async fn export_json(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<ImportRow>, ImportExportError> {
        Ok(self.load_page(table, &query).await?.rows)
    }

    async fn export_excel(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<u8>, ImportExportError> {
        let page = self.load_page(table, &query).await?;
        Ok(spreadsheet(&page.rows, page.columns.as_deref()))
    }

    async fn get_job_status(&self, job_id: Uuid) -> ImportJobStatus {
        let state = self
            .jobs
            .lock()
            .expect("job history lock poisoned")
            .get(&job_id)
            .cloned()
            .unwrap_or(ImportJobState::Pending);
        ImportJobStatus { job_id, state }
    }
}
