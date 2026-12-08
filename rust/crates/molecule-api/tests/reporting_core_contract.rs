use std::sync::Arc;

use async_trait::async_trait;
use indexmap::indexmap;
use molecule_api::{
    bond::{Configure, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
    reporting::{
        AggregateQuery, AggregateResult, ExportFormat, REPORTING, ReportError, ReportQuery,
        ReportingClient, ReportingProvider, ScheduledReport, TimeInterval, TimeSeriesPoint,
        TimeSeriesQuery, TimeSeriesResult,
    },
};
use serde_json::json;
use uuid::Uuid;

struct Reports;

#[async_trait]
impl ReportingProvider for Reports {
    async fn aggregate(&self, query: &AggregateQuery) -> Result<AggregateResult, ReportError> {
        assert_eq!(query.table, "rust-report");
        assert_eq!(query.measures[0].function.as_str(), "countDistinct");
        assert_eq!(query.order_by[0].field, "visitors");
        assert_eq!(query.limit.unwrap().get(), 5);
        Ok(AggregateResult {
            rows: vec![indexmap! {"visitors".into()=>json!(2)}],
            total: 7,
        })
    }

    async fn time_series(&self, query: &TimeSeriesQuery) -> Result<TimeSeriesResult, ReportError> {
        assert_eq!(query.date_field, "visited_at");
        assert_eq!(query.interval, TimeInterval::Day);
        Ok(TimeSeriesResult {
            points: vec![TimeSeriesPoint {
                date: "2026-12-01T00:00:00.000Z".into(),
                values: indexmap! {"visitors".into()=>2.0},
            }],
            interval: query.interval,
        })
    }

    async fn export(
        &self,
        query: &ReportQuery,
        format: ExportFormat,
    ) -> Result<Vec<u8>, ReportError> {
        assert!(matches!(query, ReportQuery::TimeSeries(_)));
        assert_eq!(format, ExportFormat::Csv);
        Ok(b"date,visitors\n".to_vec())
    }

    async fn schedule(&self, _report: ScheduledReport) -> Result<Uuid, ReportError> {
        Err(ReportError::InvalidSchedule)
    }

    async fn cancel_schedule(&self, _id: Uuid) -> Result<(), ReportError> {
        Err(ReportError::InvalidSchedule)
    }

    async fn schedule_id(&self, report: ScheduledReport) -> Result<String, ReportError> {
        assert_eq!(report.schedule, "0 7 * * 1");
        assert_eq!(report.recipients, ["rust-fixture@example.test"]);
        assert_eq!(report.format, ExportFormat::Xlsx);
        Ok("rust-weekly-report".into())
    }

    async fn cancel_schedule_id(&self, identifier: &str) -> Result<(), ReportError> {
        assert_eq!(identifier, "rust-weekly-report");
        Ok(())
    }
}

struct Locale;

impl Translator for Locale {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[tokio::test]
async fn reporting_core_dispatches_all_operations_and_keeps_opaque_schedule_identifiers() {
    let registry = Registry::default();
    let client = ReportingClient::new(&registry);
    assert!(!client.has_provider());
    assert!(registry.validate_bonds().is_err());
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "Reporting provider not configured. Call setProvider() first."
    );
    registry.bond(I18N, Arc::new(Locale));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-reporting.error.noProvider"
    );
    let provider: Arc<dyn ReportingProvider> = Arc::new(Reports);
    registry.bond(REPORTING, provider.clone());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    assert!(registry.validate_bonds().is_ok());
    assert!(client.has_provider());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(provider).is_err());
    assert!(!ReportingClient::new(&Registry::default()).has_provider());

    let aggregate = json!({
        "table":"rust-report","measures":[{"field":"visitor_id","function":"countDistinct","alias":"visitors"}],
        "dimensions":["region"],"filters":[{"field":"plan","operator":"notIn","value":["rust-basic"]}],
        "having":[{"field":"visitors","operator":"gte","value":2}],
        "orderBy":[{"field":"visitors","direction":"desc"}], "limit":5
    });
    let query: AggregateQuery = serde_json::from_value(aggregate.clone()).unwrap();
    assert_eq!(serde_json::to_value(&query).unwrap(), aggregate);
    let response = client.aggregate(&query).await.unwrap();
    assert_eq!(
        serde_json::to_value(response).unwrap(),
        json!({"rows":[{"visitors":2}],"total":7})
    );

    let series = json!({
        "table":"rust-report","dateField":"visited_at","interval":"day",
        "measures":[{"field":"visitor_id","function":"countDistinct","alias":"visitors"}],
        "startDate":"2026-12-01T00:00:00.000Z","endDate":"2026-12-03T00:00:00.120Z"
    });
    let query: TimeSeriesQuery = serde_json::from_value(series.clone()).unwrap();
    assert_eq!(serde_json::to_value(&query).unwrap(), series);
    let response = client.time_series(&query).await.unwrap();
    assert_eq!(
        serde_json::to_value(response).unwrap(),
        json!({
            "points":[{"date":"2026-12-01T00:00:00.000Z","values":{"visitors":2.0}}],"interval":"day"
        })
    );
    let query = ReportQuery::TimeSeries(query);
    assert_eq!(
        client.export(&query, ExportFormat::Csv).await.unwrap(),
        b"date,visitors\n"
    );
    let id = client
        .schedule(ScheduledReport {
            name: "Rust weekly report".into(),
            query,
            format: ExportFormat::Xlsx,
            schedule: "0 7 * * 1".into(),
            recipients: vec!["rust-fixture@example.test".into()],
        })
        .await
        .unwrap();
    assert_eq!(id, "rust-weekly-report");
    client.cancel_schedule(&id).await.unwrap();
}
