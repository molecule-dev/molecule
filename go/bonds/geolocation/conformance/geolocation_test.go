package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/geolocation/google"
	"github.com/molecule-dev/molecule/go/bonds/geolocation/mapbox"
	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

var tallinn = geolocation.Coordinates{Lat: 59.43, Lng: 24.75}

func TestGoogleWire(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if params.Get("key") != "fixture" || params.Get("region") != "ee" {
			t.Error("Google Maps request lost its credential or region")
			w.WriteHeader(400)
			return
		}
		switch r.URL.Path {
		case "/maps/api/geocode/json":
			if params.Get("address") == "go missing" {
				_, _ = w.Write([]byte(`{"status":"ZERO_RESULTS"}`))
				return
			}
			if params.Get("address") == "go denied" {
				_, _ = w.Write([]byte(`{"status":"REQUEST_DENIED","error_message":"fixture private upstream data"}`))
				return
			}
			if params.Get("address") != "Tallinn & Old Town" && params.Get("latlng") != "59.43,24.75" {
				t.Error("Google Maps equality or coordinate order changed")
			}
			_, _ = w.Write([]byte(`{"status":"OK","results":[{"place_id":"fixture-city","formatted_address":"Tallinn, Estonia","address_components":[{"long_name":"Tallinn","types":["sublocality_level_1"]},{"long_name":"Estonia","short_name":"EE","types":["country"]}],"geometry":{"location":{"lat":59.43,"lng":24.75},"viewport":{"northeast":{"lat":60,"lng":25},"southwest":{"lat":59,"lng":24}}}}]}`))
		case "/maps/api/place/autocomplete/json":
			if params.Get("sessiontoken") != "go-session" || params.Get("location") != "59.43,24.75" ||
				params.Get("radius") != "2500" || params.Get("components") != "country:ee|country:fi" || params.Get("language") != "et" {
				t.Error("Google Places query lost geospatial bias, language, or session options")
			}
			_, _ = w.Write([]byte(`{"status":"OK","predictions":[{"place_id":"fixture-city","description":"Tallinn, Estonia","structured_formatting":{"main_text":"Tallinn","secondary_text":"Estonia"}},{"place_id":"ignored"}]}`))
		case "/maps/api/timezone/json":
			if params.Get("timestamp") != "1735776000" || params.Get("location") != "59.43,24.75" {
				t.Error("Google Maps timezone did not use the requested point and clock")
			}
			_, _ = w.Write([]byte(`{"status":"OK","timeZoneId":"Europe/Tallinn","timeZoneName":"East European standard time","rawOffset":7200,"dstOffset":0}`))
		default:
			t.Error("Google Maps used an unexpected endpoint")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := google.New(google.Config{APIKey: "fixture", BaseURL: srv.URL, Region: "ee", Language: "en", Clock: func() time.Time { return time.Unix(1735776000, 0) }})
	if err != nil {
		t.Fatal(err)
	}
	fixtureContract(t, provider)
	if rows, err := provider.Geocode(t.Context(), "go missing"); err != nil || rows == nil || len(rows) != 0 {
		t.Fatalf("Google empty geocoding did not produce an empty array: %v", err)
	}
	if _, err := provider.Geocode(t.Context(), "go denied"); !errors.Is(err, geolocation.ErrUpstream) || strings.Contains(err.Error(), "fixture") {
		t.Fatal("Google Maps denial leaked vendor details")
	}
	tz, err := provider.Timezone(t.Context(), tallinn)
	if err != nil || tz.ID != "Europe/Tallinn" || tz.RawOffset != 7200 {
		t.Fatalf("Google timezone did not normalize: %+v %v", tz, err)
	}
}

func TestGoogleCredentialScopeAndRedirects(t *testing.T) {
	const key = "go-test-google-maps-key"
	var outsiderCalls atomic.Int32
	outsider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		outsiderCalls.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer outsider.Close()
	var approvedCalls atomic.Int32
	approved := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		approvedCalls.Add(1)
		if r.URL.Query().Get("key") != key {
			t.Error("the configured Google Maps origin did not receive its project key")
		}
		http.Redirect(w, r, outsider.URL+r.URL.RequestURI(), http.StatusTemporaryRedirect)
	}))
	defer approved.Close()
	t.Setenv("GOOGLE_MAPS_API_KEY", key)
	t.Setenv("GOOGLE_MAPS_BASE_URL", approved.URL)
	other, err := google.New(google.Config{BaseURL: outsider.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, unbound := other.Geocode(t.Context(), "Tallinn")
	if !errors.Is(unbound, geolocation.ErrMissingKey) || outsiderCalls.Load() != 0 {
		t.Fatal("an unrelated Google Maps origin inherited the deployment key")
	}
	var configuration *secrets.ConfigError
	if !errors.As(unbound, &configuration) || configuration.ErrorKey() != "config.notConfigured" || configuration.StatusCode() != 503 || !strings.Contains(configuration.Error(), "GOOGLE_MAPS_API_KEY") {
		t.Fatal("Google Maps returned an unactionable missing-key error")
	}
	provider, err := google.New(google.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Geocode(t.Context(), "Tallinn"); !errors.Is(err, geolocation.ErrUpstream) || approvedCalls.Load() != 1 || outsiderCalls.Load() != 0 {
		t.Fatal("a credentialed Google Maps redirect reached another origin")
	}
	config := google.Config{APIKey: key}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%+v %#v", config, provider), key) {
		t.Fatal("Google Maps configuration formatting exposed the project key")
	}
}

func TestGoogleMapsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_GOOGLE_MAPS") != "1" || os.Getenv("GOOGLE_MAPS_API_KEY") == "" {
		t.Skip("requires an opted-in Google Maps project key")
	}
	provider, err := google.New(google.Config{BaseURL: "https://maps.googleapis.com", Timeout: 10 * time.Second})
	if err != nil {
		t.Fatal("could not set up the configured live Google Maps client")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	check := func(t *testing.T, err error, matched bool) {
		t.Helper()
		switch {
		case errors.Is(err, google.ErrRequestDenied):
			t.Fatal("Google Maps returned REQUEST_DENIED for the configured key")
		case errors.Is(err, geolocation.ErrRateLimit):
			t.Fatal("Google Maps reported a quota or rate limit")
		case err != nil:
			t.Fatal("Google Maps did not complete the live request")
		case !matched:
			t.Fatal("Google Maps did not return the expected public fixture")
		}
	}
	t.Run("geocode", func(t *testing.T) {
		result, err := provider.Geocode(ctx, "Tallinn, Estonia")
		check(t, err, len(result) > 0 && result[0].Components.CountryCode == "EE")
	})
	t.Run("places", func(t *testing.T) {
		result, err := provider.Autocomplete(ctx, "Tallinn", geolocation.AutocompleteOptions{Countries: []string{"ee"}, Limit: 1})
		check(t, err, len(result) == 1 && result[0].PlaceID != "")
	})
	t.Run("timezone", func(t *testing.T) {
		result, err := provider.Timezone(ctx, tallinn)
		check(t, err, result.ID == "Europe/Tallinn")
	})
}

func TestMapboxWire(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if params.Get("access_token") != "fixture" {
			t.Error("Mapbox request lost its credential")
			w.WriteHeader(400)
			return
		}
		switch r.URL.Path {
		case "/search/geocode/v6/forward", "/search/geocode/v6/reverse":
			if params.Get("q") != "Tallinn & Old Town" && (params.Get("latitude") != "59.43" || params.Get("longitude") != "24.75") {
				t.Error("Mapbox query lost the address or coordinate order")
			}
			_, _ = w.Write([]byte(`{"features":[{"properties":{"mapbox_id":"fixture-city","name":"Tallinn","full_address":"Tallinn, Estonia","context":{"place":{"name":"Tallinn"},"country":{"name":"Estonia","country_code":"ee"}}},"geometry":{"coordinates":[24.75,59.43]},"bbox":[24,59,25,60]}]}`))
		case "/search/searchbox/v1/suggest":
			if params.Get("session_token") != "go-session" || params.Get("proximity") != "24.75,59.43" || params.Get("country") != "ee,fi" ||
				params.Get("language") != "et" || params.Get("limit") != "1" {
				t.Error("Mapbox suggestion request lost location, country, or session options")
			}
			_, _ = w.Write([]byte(`{"suggestions":[{"mapbox_id":"fixture-city","name":"Tallinn","place_formatted":"Estonia","full_address":"Tallinn, Estonia"}]}`))
		default:
			t.Error("Mapbox used an unexpected endpoint")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := mapbox.New(mapbox.Config{AccessToken: "fixture", BaseURL: srv.URL, Country: "ee", Language: "en"})
	if err != nil {
		t.Fatal(err)
	}
	fixtureContract(t, provider)
}

func fixtureContract(t *testing.T, provider geolocation.Autocompleter) {
	t.Helper()
	ctx := t.Context()
	for _, fetch := range []func() ([]geolocation.Result, error){
		func() ([]geolocation.Result, error) { return provider.Geocode(ctx, "Tallinn & Old Town") },
		func() ([]geolocation.Result, error) { return provider.ReverseGeocode(ctx, tallinn) },
	} {
		rows, err := fetch()
		if err != nil || len(rows) != 1 || rows[0].Coordinates != tallinn || rows[0].Components.City != "Tallinn" || rows[0].Components.CountryCode != "EE" ||
			rows[0].Bounds == nil || rows[0].Bounds.Northeast.Lat != 60 || rows[0].PlaceID != "fixture-city" {
			t.Fatalf("geolocation result did not preserve canonical coordinates, bounds or country: %v", err)
		}
	}
	suggestions, err := provider.Autocomplete(ctx, "Tall", geolocation.AutocompleteOptions{Location: &tallinn, RadiusMetres: 2500, Countries: []string{"ee", "fi"},
		Limit: 1, Language: "et", SessionToken: "go-session"})
	if err != nil || len(suggestions) != 1 || suggestions[0].PlaceID != "fixture-city" || suggestions[0].MainText != "Tallinn" || suggestions[0].SecondaryText != "Estonia" {
		t.Fatalf("autocomplete did not preserve normalized suggestion text: %v", err)
	}
	if distance, err := provider.Distance(geolocation.Coordinates{}, geolocation.Coordinates{Lng: 1}, geolocation.Miles); err != nil || math.Abs(distance-69.0933) > 0.0001 {
		t.Fatalf("Haversine result or units changed: %.4f, %v", distance, err)
	}
	if _, err := provider.ReverseGeocode(ctx, geolocation.Coordinates{Lat: math.NaN()}); !errors.Is(err, geolocation.ErrCoordinates) {
		t.Fatal("invalid coordinates reached the vendor")
	}
}

func TestGeolocationVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for bounded geolocation verification")
	}
	for _, fixture := range []struct {
		name, binding string
		provider      func(string) (geolocation.Provider, error)
	}{
		{"google", "GOOGLE_MAPS_API_KEY", func(key string) (geolocation.Provider, error) { return google.New(google.Config{APIKey: key}) }},
		{"mapbox", "MAPBOX_ACCESS_TOKEN", func(key string) (geolocation.Provider, error) { return mapbox.New(mapbox.Config{AccessToken: key}) }},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			if fixture.name == "google" && os.Getenv("MOLECULE_TEST_LIVE_GOOGLE_MAPS") != "1" {
				t.Skip("set MOLECULE_TEST_LIVE_GOOGLE_MAPS=1 when authenticated Geocoding API access is configured")
			}
			key := os.Getenv(fixture.binding)
			if key == "" {
				t.Skip("credential binding is absent")
			}
			provider, err := fixture.provider(key)
			if err != nil {
				t.Fatal("vendor geolocation configuration is invalid")
			}
			rows, err := provider.Geocode(t.Context(), "Tallinn, Estonia")
			if err != nil || len(rows) == 0 || math.Abs(rows[0].Lat-tallinn.Lat) > 0.4 || math.Abs(rows[0].Lng-tallinn.Lng) > 0.4 {
				t.Fatalf("live geocoding did not locate the public fixture: %v", err)
			}
		})
	}
}
