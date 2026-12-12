use std::{error::Error as _, sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::{
    analytics::{
        ANALYTICS, Analytics, AnalyticsClient, AnalyticsError, BondFailure, BondFailures,
        ClientError, Event, PageView, Properties, User,
    },
    bond::{MissingBond, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

struct Capture {
    calls: UnboundedSender<Value>,
    groups: bool,
}

#[async_trait]
impl Analytics for Capture {
    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        self.calls.send(json!({"identify": user})).unwrap();
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.calls.send(json!({"track": event})).unwrap();
        Ok(())
    }

    async fn page(&self, view: PageView) -> Result<(), AnalyticsError> {
        self.calls.send(json!({"page": view})).unwrap();
        Ok(())
    }

    async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), AnalyticsError> {
        if !self.groups {
            return Err(AnalyticsError::GroupUnsupported);
        }
        self.calls
            .send(json!({"group": id,"traits": traits}))
            .unwrap();
        Ok(())
    }

    async fn reset(&self) -> Result<(), AnalyticsError> {
        self.calls.send(json!({"reset": true})).unwrap();
        Ok(())
    }

    async fn flush(&self) -> Result<(), AnalyticsError> {
        self.calls.send(json!({"flush": true})).unwrap();
        Ok(())
    }
}

fn recorded(groups: bool) -> (Arc<Capture>, UnboundedReceiver<Value>) {
    let (calls, receiver) = unbounded_channel();
    (Arc::new(Capture { calls, groups }), receiver)
}

async fn recv(receiver: &mut UnboundedReceiver<Value>) -> Value {
    tokio::time::timeout(Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn analytics_core_localizes_absence_and_delegates_to_the_current_application_provider() {
    struct Local;
    impl Translator for Local {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-{key}")
        }
    }

    let bonds = Arc::new(Registry::default());
    let client = AnalyticsClient::new(bonds.clone());
    assert!(!client.has_provider());
    let missing = client.flush().await.unwrap_err();
    assert_eq!(
        missing.to_string(),
        "Analytics provider not configured. Call setProvider() first."
    );
    assert!(
        missing
            .source()
            .unwrap()
            .downcast_ref::<MissingBond>()
            .is_some()
    );
    bonds.bond(I18N, Arc::new(Local));
    assert_eq!(
        client.reset().await.unwrap_err().to_string(),
        "rust-analytics.error.noProvider"
    );

    let (without_groups, mut previous) = recorded(false);
    client.set_provider(without_groups);
    assert!(client.has_provider());
    let error = client.group("rust-team", None).await.unwrap_err();
    assert!(
        matches!(&error, ClientError::GroupUnsupported { message } if message == "rust-analytics.error.noGroupSupport")
    );
    assert!(previous.try_recv().is_err());

    let (replacement, mut current) = recorded(true);
    client.set_provider(replacement);
    client
        .identify(User {
            user_id: "rust-visitor".into(),
            email: None,
            name: None,
            traits: None,
        })
        .await
        .unwrap();
    client
        .track(Event {
            name: "rust-event".into(),
            ..Event::default()
        })
        .await
        .unwrap();
    client
        .page(PageView {
            path: Some("/rust-test".into()),
            ..PageView::default()
        })
        .await
        .unwrap();
    client.group("rust-team", None).await.unwrap();
    client.reset().await.unwrap();
    client.flush().await.unwrap();
    assert_eq!(
        recv(&mut current).await,
        json!({"identify":{"userId":"rust-visitor"}})
    );
    assert_eq!(
        recv(&mut current).await,
        json!({"track":{"name":"rust-event"}})
    );
    assert_eq!(
        recv(&mut current).await,
        json!({"page":{"path":"/rust-test"}})
    );
    assert_eq!(
        recv(&mut current).await,
        json!({"group":"rust-team","traits":null})
    );
    assert_eq!(recv(&mut current).await, json!({"reset":true}));
    assert_eq!(recv(&mut current).await, json!({"flush":true}));
    assert!(previous.try_recv().is_err());
    assert!(!AnalyticsClient::new(Arc::new(Registry::default())).has_provider());
}

fn failure(operation: &'static str) -> BondFailure {
    BondFailure {
        bond: "rust-example",
        operation,
        error_name: "Unavailable",
        detail: Some("503"),
        message: Some("Temporary provider failure"),
    }
}

#[tokio::test]
async fn bond_failures_are_silent_when_unbound_and_throttled_per_safe_class() {
    let bonds = Arc::new(Registry::default());
    let failures = BondFailures::new(bonds.clone());
    failures.track(failure("send"));
    let (provider, mut observed) = recorded(false);
    bonds.bond(ANALYTICS, provider);
    failures.track(failure("send"));
    failures.track(failure("send"));
    let first = recv(&mut observed).await;
    assert_eq!(
        first,
        json!({"track":{"name":"bond.failure","properties":{
            "bond":"rust-example","operation":"send","errorName":"Unavailable","message":"Temporary provider failure","detail":"503"
        }}})
    );
    failures.track(failure("receive"));
    let second = recv(&mut observed).await;
    assert_eq!(second["track"]["properties"]["operation"], "receive");
    assert!(observed.try_recv().is_err());

    failures.reset_throttle();
    failures.track(failure("send"));
    assert_eq!(recv(&mut observed).await, first);
}

#[test]
fn reporting_failure_in_a_sync_context_is_a_nonblocking_no_op() {
    let bonds = Arc::new(Registry::default());
    let (provider, mut observed) = recorded(false);
    bonds.bond(ANALYTICS, provider);
    BondFailures::new(bonds).track(failure("open"));
    assert!(observed.try_recv().is_err());
}
