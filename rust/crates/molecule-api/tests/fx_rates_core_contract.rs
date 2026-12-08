use std::{
    error::Error as _,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, MissingBond, Registry},
    fx_rates::{
        DailyRates, FX_RATES, FxError, FxRatesClient, FxRatesClientError, FxRatesProvider, Options,
    },
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::json;

#[derive(Default)]
struct Fixture {
    calls: Mutex<Vec<Option<chrono::DateTime<chrono::Utc>>>>,
}

#[async_trait]
impl FxRatesProvider for Fixture {
    async fn daily_rates(&self, options: Options) -> Result<DailyRates, FxError> {
        self.calls.lock().unwrap().push(options.as_of);
        Ok(DailyRates {
            pivot: "USD".into(),
            as_of: options
                .as_of
                .unwrap_or_else(|| "2026-03-01T00:00:00Z".parse().unwrap()),
            rates: [
                ("USD".into(), 1.0),
                ("GBP".into(), 0.5),
                ("JPY".into(), 100.0),
            ]
            .into(),
        })
    }

    async fn supported_currencies(&self) -> Result<Vec<String>, FxError> {
        Ok(["GBP", "JPY", "USD"].map(String::from).into())
    }
}

#[tokio::test]
async fn fx_rates_application_methods_forward_options_and_preserve_daily_and_quote_shapes() {
    let registry = Registry::default();
    let client = FxRatesClient::new(&registry);
    let provider = Arc::new(Fixture::default());
    registry.bond(FX_RATES, provider.clone());
    assert!(client.has_provider());
    assert!(registry.validate_bonds().is_ok());
    let options: Options =
        serde_json::from_value(json!({"asOf":"2026-03-12T17:03:00.000Z"})).unwrap();
    assert_eq!(client.rate("GBP", "JPY", options).await.unwrap(), 200.0);
    assert_eq!(client.convert(-3, "USD", "GBP", options).await.unwrap(), -1);
    assert_eq!(client.convert(3, "USD", "GBP", options).await.unwrap(), 2);
    assert!(matches!(
        client.convert(i64::MAX, "USD", "GBP", options).await,
        Err(FxRatesClientError::Provider(FxError::AmountOutOfRange))
    ));
    assert!(matches!(
        client.rate("USD", "ZZZ", options).await,
        Err(FxRatesClientError::Provider(FxError::MissingTargetCurrency))
    ));
    assert_eq!(
        client.supported_currencies().await.unwrap(),
        ["GBP", "JPY", "USD"]
    );
    let rates = client.daily_rates(options).await.unwrap();
    assert_eq!(
        serde_json::to_value(&rates).unwrap(),
        json!({
            "pivot":"USD", "asOf":"2026-03-12T17:03:00.000Z", "rates":{"USD":1.0,"GBP":0.5,"JPY":100.0}
        })
    );
    assert_eq!(
        serde_json::to_value(rates.quote("GBP", "JPY").unwrap()).unwrap(),
        json!({
            "from":"GBP", "to":"JPY", "rate":200.0, "asOf":"2026-03-12T17:03:00.000Z"
        })
    );
    assert_eq!(serde_json::to_value(Options::default()).unwrap(), json!({}));
    assert_eq!(*provider.calls.lock().unwrap(), [options.as_of; 5]);
}

#[tokio::test]
async fn fx_rates_requires_and_localizes_the_application_singleton() {
    struct Localized;
    impl Translator for Localized {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-{key}")
        }
    }
    let registry = Registry::default();
    let client = FxRatesClient::new(&registry);
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["fx-rates"]);
    assert!(!client.has_provider());
    for error in [
        client.provider().err().unwrap(),
        client
            .rate("USD", "GBP", Options::default())
            .await
            .unwrap_err(),
        client.daily_rates(Options::default()).await.unwrap_err(),
        client
            .convert(0, "USD", "GBP", Options::default())
            .await
            .unwrap_err(),
        client.supported_currencies().await.unwrap_err(),
    ] {
        assert_eq!(
            error.to_string(),
            "FX-rates provider not configured. Call setProvider() first."
        );
        assert_eq!(
            error
                .source()
                .unwrap()
                .downcast_ref::<MissingBond>()
                .unwrap()
                .category,
            "fx-rates"
        );
    }
    registry.bond(I18N, Arc::new(Localized));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-fxRates.error.noProvider"
    );
    let first: Arc<dyn FxRatesProvider> = Arc::new(Fixture::default());
    let second: Arc<dyn FxRatesProvider> = Arc::new(Fixture::default());
    client.set_provider(first.clone()).unwrap();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert_eq!(
        client.set_provider(second.clone()).unwrap_err().category,
        "fx-rates"
    );
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &first));
    registry.configure(Configure {
        strict: Some(false),
        ..Configure::default()
    });
    client.set_provider(second.clone()).unwrap();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &second));
}
