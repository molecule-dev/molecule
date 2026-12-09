use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    geolocation::{
        AddressComponents, AutocompleteOptions, Capabilities, DistanceUnit, GEOLOCATION, GeoResult,
        GeolocationClient, GeolocationError, GeolocationProvider, LatLng, PlaceSuggestion,
        Timezone,
    },
    http::HttpError,
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::json;

const POINT: LatLng = LatLng {
    lat: 59.44,
    lng: 24.75,
};

struct Geocoder(Capabilities);

#[async_trait]
impl GeolocationProvider for Geocoder {
    fn capabilities(&self) -> Capabilities {
        self.0
    }

    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError> {
        if address != "Tallinn" {
            return Err(HttpError::TimedOut);
        }
        Ok(vec![GeoResult {
            location: POINT,
            formatted_address: "Tallinn, Estonia".into(),
            components: AddressComponents {
                country_code: Some("EE".into()),
                ..AddressComponents::default()
            },
            place_id: Some("rust-place".into()),
            bounds: None,
        }])
    }

    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError> {
        assert_eq!(point, POINT);
        self.geocode("Tallinn").await
    }

    async fn autocomplete(
        &self,
        query: &str,
        options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, HttpError> {
        assert_eq!(query, "Tall");
        assert_eq!(options.unwrap().countries.as_deref().unwrap(), ["EE"]);
        Ok(vec![PlaceSuggestion {
            place_id: "rust-place".into(),
            main_text: "Tallinn".into(),
            secondary_text: "Estonia".into(),
            description: "Tallinn, Estonia".into(),
            location: Some(POINT),
        }])
    }

    async fn timezone(&self, point: LatLng) -> Result<Timezone, HttpError> {
        assert_eq!(point, POINT);
        Ok(Timezone {
            time_zone_id: "Europe/Tallinn".into(),
            time_zone_name: "Eastern European Time".into(),
            raw_offset: 7200,
            dst_offset: 0,
        })
    }
}

struct Messages;

impl Translator for Messages {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[tokio::test]
async fn geolocation_core_dispatches_public_operations_and_localizes_optional_feature_errors() {
    let registry = Registry::default();
    let client = GeolocationClient::new(&registry);
    assert!(registry.validate_bonds().is_err());
    assert!(!client.has_provider());
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "Geolocation provider not configured. Bond one first using bond('geolocation', provider)."
    );
    registry.bond(I18N, Arc::new(Messages));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-geolocation.error.noProvider"
    );
    let minimal: Arc<dyn GeolocationProvider> = Arc::new(Geocoder(Capabilities::default()));
    client.set_provider(minimal.clone()).unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &minimal));
    assert_eq!(
        client
            .autocomplete("Tall", None)
            .await
            .unwrap_err()
            .to_string(),
        "rust-geolocation.error.autocompleteNotSupported"
    );
    assert_eq!(
        client.timezone(POINT).await.unwrap_err().to_string(),
        "rust-geolocation.error.getTimezoneNotSupported"
    );

    let full: Arc<dyn GeolocationProvider> = Arc::new(Geocoder(Capabilities {
        autocomplete: true,
        timezone: true,
    }));
    registry.bond(GEOLOCATION, full.clone());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &full));
    assert!(client.has_provider());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(minimal).is_err());
    assert!(!GeolocationClient::new(&Registry::default()).has_provider());

    let forward = client.geocode("Tallinn").await.unwrap();
    assert_eq!(
        serde_json::to_value(&forward[0]).unwrap(),
        json!({
            "lat":59.44,"lng":24.75,"formattedAddress":"Tallinn, Estonia","components":{"countryCode":"EE"},"placeId":"rust-place"
        })
    );
    assert_eq!(client.reverse_geocode(POINT).await.unwrap(), forward);
    assert!(matches!(
        client.geocode("rust-timeout").await,
        Err(GeolocationError::Provider(HttpError::TimedOut))
    ));
    let from = LatLng { lat: 0.0, lng: 0.0 };
    let to = LatLng { lat: 0.0, lng: 1.0 };
    let km = client.distance(from, to, DistanceUnit::Km).unwrap();
    let miles = client.distance(from, to, DistanceUnit::Mi).unwrap();
    assert!((km - 111.195).abs() < 0.01);
    assert!((miles - 69.093).abs() < 0.01);

    let data = json!({"countries":["EE"],"radius":500,"sessionToken":"rust-location-search"});
    let options: AutocompleteOptions = serde_json::from_value(data.clone()).unwrap();
    assert_eq!(serde_json::to_value(&options).unwrap(), data);
    assert_eq!(
        client.autocomplete("Tall", Some(&options)).await.unwrap()[0].place_id,
        "rust-place"
    );
    assert_eq!(
        serde_json::to_value(client.timezone(POINT).await.unwrap()).unwrap(),
        json!({
            "timeZoneId":"Europe/Tallinn","timeZoneName":"Eastern European Time","rawOffset":7200,"dstOffset":0
        })
    );
}
