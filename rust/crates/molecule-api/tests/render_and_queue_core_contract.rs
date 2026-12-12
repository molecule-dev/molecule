use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    http::ServiceError,
    i18n::{I18N, TranslateOptions, Translator, Values},
    pdf::{self, Metadata, Options as PdfOptions, PdfClient, PdfProvider, Rasterize, Watermark},
    queue::{
        Delivery, Message, Queue, QueueClient, QueueClientError, QueueError, QueueFuture,
        QueueName, QueueProvider, Receipt, ReceiveOptions, SubscribeConfig,
    },
    screenshots::{
        self, Format, Options as ScreenshotOptions, ScreenshotClient, ScreenshotProvider, Source,
    },
};
use serde_json::{Map, Value, json};

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("i18n:{key}")
    }
}

struct StubPdf;

#[async_trait]
impl PdfProvider for StubPdf {
    async fn render_html(
        &self,
        html: &str,
        _options: Option<&PdfOptions>,
    ) -> Result<Vec<u8>, ServiceError> {
        Ok(format!("PDF:{html}").into_bytes())
    }

    async fn render_template(
        &self,
        template: &str,
        data: &Map<String, Value>,
        _options: Option<&PdfOptions>,
    ) -> Result<Vec<u8>, ServiceError> {
        Ok(format!("TPL:{template}:{}", data.len()).into_bytes())
    }

    async fn merge(&self, pdfs: &[&[u8]]) -> Result<Vec<u8>, ServiceError> {
        Ok(pdfs.concat())
    }

    async fn watermark(
        &self,
        pdf: &[u8],
        text: &str,
        _options: Option<&Watermark>,
    ) -> Result<Vec<u8>, ServiceError> {
        let mut out = pdf.to_vec();
        out.extend_from_slice(text.as_bytes());
        Ok(out)
    }

    async fn page_count(&self, _pdf: &[u8]) -> Result<usize, ServiceError> {
        Ok(3)
    }

    async fn metadata(&self, _pdf: &[u8]) -> Result<Metadata, ServiceError> {
        Ok(Metadata {
            page_count: 3,
            title: Some("Invoice".to_owned()),
            ..Metadata::default()
        })
    }

    async fn to_images(
        &self,
        _pdf: &[u8],
        _options: Option<&Rasterize>,
    ) -> Result<Vec<Vec<u8>>, ServiceError> {
        Ok(vec![b"img1".to_vec()])
    }
}

#[tokio::test]
async fn pdf_core_convenience_helpers_and_rasterize_serialization_match_contract() {
    let registry = Registry::default();
    let client = PdfClient::new(&registry);

    assert!(!pdf::has_provider(&registry));
    assert!(!client.has_provider());
    assert_eq!(
        pdf::get_provider(&registry).err().unwrap().to_string(),
        "PDF provider not configured. Call setProvider() first."
    );

    registry.bond(I18N, Arc::new(Translations));
    assert_eq!(
        client.get_provider().err().unwrap().to_string(),
        "i18n:pdf.error.noProvider"
    );

    pdf::set_provider(&registry, Arc::new(StubPdf)).unwrap();
    assert!(pdf::has_provider(&registry));
    assert_eq!(
        pdf::from_html(&registry, "<h1>Hi</h1>", None)
            .await
            .unwrap(),
        b"PDF:<h1>Hi</h1>"
    );
    let mut data = Map::new();
    data.insert("name".to_owned(), json!("Ada"));
    assert_eq!(
        client.from_template("hello", &data, None).await.unwrap(),
        b"TPL:hello:1"
    );
    assert_eq!(pdf::merge(&registry, &[b"a", b"b"]).await.unwrap(), b"ab");
    assert_eq!(
        pdf::add_watermark(&registry, b"doc:", "DRAFT", None)
            .await
            .unwrap(),
        b"doc:DRAFT"
    );
    assert_eq!(pdf::get_page_count(&registry, b"doc").await.unwrap(), 3);
    assert_eq!(
        pdf::get_metadata(&registry, b"doc")
            .await
            .unwrap()
            .title
            .as_deref(),
        Some("Invoice")
    );
    assert_eq!(
        pdf::to_images(&registry, b"doc", None).await.unwrap(),
        vec![b"img1".to_vec()]
    );

    // Rasterize omits None optional fields when serialized
    let sparse = Rasterize {
        dpi: Some(150),
        ..Rasterize::default()
    };
    assert_eq!(serde_json::to_value(&sparse).unwrap(), json!({"dpi": 150}));
    let full = Rasterize {
        format: Some(Format::Png),
        dpi: Some(300),
        pages: Some(vec![1, 2]),
        quality: Some(90),
    };
    assert_eq!(
        serde_json::from_value::<Rasterize>(serde_json::to_value(&full).unwrap()).unwrap(),
        full
    );
}

struct StubScreenshot;

#[async_trait]
impl ScreenshotProvider for StubScreenshot {
    async fn capture(
        &self,
        source: Source,
        _options: Option<ScreenshotOptions>,
    ) -> Result<Vec<u8>, ServiceError> {
        match source {
            Source::Url(url) => Ok(format!("URL:{url}").into_bytes()),
            Source::Html(html) => Ok(format!("HTML:{html}").into_bytes()),
        }
    }
}

#[tokio::test]
async fn screenshots_core_source_derives_and_convenience_helpers_match_contract() {
    // Source supports Debug, Deserialize, and PartialEq round-trips
    let url_source = Source::Url(url::Url::parse("https://example.test/page").unwrap());
    let url_wire = serde_json::to_value(&url_source).unwrap();
    assert_eq!(url_wire, json!({"url": "https://example.test/page"}));
    assert_eq!(
        serde_json::from_value::<Source>(url_wire).unwrap(),
        url_source
    );
    assert!(format!("{url_source:?}").contains("example.test"));

    let html_source = Source::Html("<p>hi</p>".to_owned());
    let html_wire = serde_json::to_value(&html_source).unwrap();
    assert_eq!(html_wire, json!({"html": "<p>hi</p>"}));
    assert_eq!(
        serde_json::from_value::<Source>(html_wire).unwrap(),
        html_source
    );

    let registry = Registry::default();
    let client = ScreenshotClient::new(&registry);
    assert!(!screenshots::has_provider(&registry));
    assert_eq!(
        screenshots::get_provider(&registry)
            .err()
            .unwrap()
            .to_string(),
        "Screenshot provider not configured. Call setProvider() first."
    );
    screenshots::set_provider(&registry, Arc::new(StubScreenshot)).unwrap();
    assert!(client.has_provider());
    assert_eq!(
        client.capture(url_source, None).await.unwrap(),
        b"URL:https://example.test/page"
    );
    assert_eq!(
        screenshots::capture(&registry, html_source, Some(ScreenshotOptions::default()))
            .await
            .unwrap(),
        b"HTML:<p>hi</p>"
    );
}

struct MinimalQueue {
    name: QueueName,
    observed_waits: Arc<Mutex<Vec<Duration>>>,
    polls: AtomicUsize,
}

struct NoopReceipt;

impl Receipt for NoopReceipt {
    fn complete(
        self: Box<Self>,
        _disposition: molecule_api::queue::Disposition,
    ) -> QueueFuture<'static, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl Queue for MinimalQueue {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, _message: Message) -> QueueFuture<'_, String> {
        Box::pin(async { Ok("id-1".to_owned()) })
    }

    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>> {
        self.observed_waits.lock().unwrap().push(options.wait);
        let poll = self.polls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            match poll {
                0 => Err(QueueError::Unavailable),
                1 => Ok(vec![Delivery::new(
                    Message::new(json!({"step": 1})),
                    "d-1".to_owned(),
                    Some(1),
                    None,
                    Box::new(NoopReceipt),
                )]),
                _ => Err(QueueError::Closed),
            }
        })
    }

    fn size(&self) -> QueueFuture<'_, usize> {
        Box::pin(async { Ok(0) })
    }

    fn purge(&self) -> QueueFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

struct MinimalQueueProvider {
    observed_waits: Arc<Mutex<Vec<Duration>>>,
}

impl QueueProvider for MinimalQueueProvider {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
        let waits = Arc::clone(&self.observed_waits);
        Box::pin(async move {
            Ok(Arc::new(MinimalQueue {
                name,
                observed_waits: waits,
                polls: AtomicUsize::new(0),
            }) as Arc<dyn Queue>)
        })
    }
}

#[tokio::test]
async fn queue_core_default_provider_methods_and_configurable_subscribe_defaults() {
    let registry = Registry::default();
    let client = QueueClient::new(&registry);
    let observed_waits = Arc::new(Mutex::new(Vec::new()));
    client
        .set_provider(Arc::new(MinimalQueueProvider {
            observed_waits: Arc::clone(&observed_waits),
        }))
        .unwrap();

    // Default provider methods compile without override and return expected defaults
    assert!(matches!(
        client.list_queues().await,
        Err(QueueClientError::Queue(QueueError::UnsupportedOption))
    ));
    assert!(matches!(
        client.delete_queue(QueueName::new("jobs").unwrap()).await,
        Err(QueueClientError::Queue(QueueError::UnsupportedOption))
    ));
    assert!(client.ping().await.is_ok());
    assert!(client.close().await.is_ok());

    // subscribe_with_config applies configured default_wait and fast error_backoff
    let handled = Arc::new(AtomicUsize::new(0));
    let handled_clone = Arc::clone(&handled);
    let sub = client
        .subscribe_with_config(
            QueueName::new("jobs").unwrap(),
            ReceiveOptions::default(),
            SubscribeConfig {
                default_wait: Duration::from_millis(75),
                empty_poll_delay: Duration::from_millis(5),
                error_backoff: Duration::from_millis(10),
            },
            move |_delivery| {
                handled_clone.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            },
        )
        .await
        .unwrap();

    // Wait briefly for poll 0 (transient error -> 10ms backoff) + poll 1 (delivery) + poll 2 (closed)
    for _ in 0..40 {
        if handled.load(Ordering::SeqCst) >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    sub.unsubscribe().await;

    assert_eq!(handled.load(Ordering::SeqCst), 1);
    let waits = observed_waits.lock().unwrap().clone();
    assert!(!waits.is_empty());
    assert!(waits.iter().all(|w| *w == Duration::from_millis(75)));
}
