package google_test

import (
	"context"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/geolocation/google"
	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type noopClient struct{ calls int }

func (c *noopClient) Do(_ context.Context, _ httpclient.Request) (httpclient.Response, error) {
	c.calls++
	return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"status":"OK"}`)}, nil
}

func TestGoogleGeolocationFullContractAndErrors(t *testing.T) {
	const testKey = "go-maps-fixture-key"

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("key") != testKey {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/maps/api/geocode/json":
			switch q.Get("address") {
			case "1600 Amphitheatre Pkwy":
				if q.Get("language") != "fr" || q.Get("region") != "US" {
					t.Errorf("expected language=fr region=US, got %v", q)
				}
				_, _ = w.Write([]byte(`{
					"status": "OK",
					"results": [{
						"place_id": "place-mv",
						"formatted_address": "1600 Amphitheatre Parkway, Mountain View, CA 94043, USA",
						"address_components": [
							{"long_name": "1600", "short_name": "1600", "types": ["street_number"]},
							{"long_name": "Amphitheatre Parkway", "short_name": "Amphitheatre Pkwy", "types": ["route"]},
							{"long_name": "Mountain View", "short_name": "Mountain View", "types": ["locality"]},
							{"long_name": "Santa Clara County", "short_name": "Santa Clara County", "types": ["administrative_area_level_2"]},
							{"long_name": "North Bayshore", "short_name": "North Bayshore", "types": ["neighborhood"]},
							{"long_name": "California", "short_name": "CA", "types": ["administrative_area_level_1"]},
							{"long_name": "United States", "short_name": "US", "types": ["country"]},
							{"long_name": "94043", "short_name": "94043", "types": ["postal_code"]}
						],
						"geometry": {
							"location": {"lat": 37.4224764, "lng": -122.0842499},
							"bounds": {"northeast": {"lat": 37.4238, "lng": -122.0829}, "southwest": {"lat": 37.4211, "lng": -122.0856}},
							"viewport": {"northeast": {"lat": 38.0, "lng": -121.0}, "southwest": {"lat": 37.0, "lng": -123.0}}
						}
					}]
				}`))
			case "no-bounds":
				_, _ = w.Write([]byte(`{"status":"OK","results":[{"place_id":"p2","formatted_address":"Sublocality City","address_components":[{"long_name":"Brooklyn","types":["sublocality_level_1"]}],"geometry":{"location":{"lat":40.6782,"lng":-73.9442}}}]}`))
			case "rate-limit-query":
				_, _ = w.Write([]byte(`{"status":"OVER_QUERY_LIMIT","error_message":"quota exceeded ` + testKey + `"}`))
			case "rate-limit-daily":
				_, _ = w.Write([]byte(`{"status":"OVER_DAILY_LIMIT"}`))
			case "request-denied":
				_, _ = w.Write([]byte(`{"status":"REQUEST_DENIED","error_message":"key rejected ` + testKey + `"}`))
			case "http-500":
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte("internal " + testKey))
			case "http-429":
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte("slow down " + testKey))
			case "slow-timeout":
				<-r.Context().Done()
			default:
				if q.Get("latlng") == "40.7128,-74.006" {
					_, _ = w.Write([]byte(`{"status":"ZERO_RESULTS","results":[]}`))
					return
				}
				_, _ = w.Write([]byte(`{"status":"INVALID_REQUEST"}`))
			}
		case "/maps/api/place/autocomplete/json":
			switch q.Get("input") {
			case "default-lang":
				if q.Get("language") != "fr" {
					t.Errorf("expected config language fallback fr, got %q", q.Get("language"))
				}
				_, _ = w.Write([]byte(`{"status":"OK","predictions":[{"place_id":"p1","description":"A, B","structured_formatting":{"main_text":"A","secondary_text":"B"}},{"place_id":"p2","description":"C, D","structured_formatting":{"main_text":"C","secondary_text":"D"}},{"place_id":"p3","description":"E, F","structured_formatting":{"main_text":"E","secondary_text":"F"}}]}`))
			case "override-lang":
				if q.Get("language") != "de" {
					t.Errorf("expected options language override de, got %q", q.Get("language"))
				}
				_, _ = w.Write([]byte(`{"status":"ZERO_RESULTS","predictions":[]}`))
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/maps/api/timezone/json":
			switch q.Get("location") {
			case "40.7128,-74.006":
				if q.Get("timestamp") != "1735776000" {
					t.Errorf("unexpected timezone timestamp: %q", q.Get("timestamp"))
				}
				_, _ = w.Write([]byte(`{"status":"OK","timeZoneId":"America/New_York","timeZoneName":"Eastern Daylight Time","rawOffset":-18000,"dstOffset":3600}`))
			case "0,0":
				_, _ = w.Write([]byte(`{"status":"ZERO_RESULTS"}`))
			case "1,1":
				_, _ = w.Write([]byte(`{"status":"INVALID_REQUEST","error_message":"bad"}`))
			default:
				_, _ = w.Write([]byte(`{"status":"OK","timeZoneId":""}`))
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	provider, err := google.New(google.Config{
		APIKey:   testKey,
		BaseURL:  server.URL,
		Language: "fr",
		Region:   "US",
		Timeout:  200 * time.Millisecond,
		Clock:    func() time.Time { return time.Unix(1735776000, 0) },
	})
	if err != nil {
		t.Fatal(err)
	}

	// All 10 address components + bounds preferred over viewport.
	results, err := provider.Geocode(t.Context(), "1600 Amphitheatre Pkwy")
	if err != nil || len(results) != 1 {
		t.Fatalf("geocode failed: %+v %v", results, err)
	}
	got := results[0]
	if got.PlaceID != "place-mv" || got.Components.StreetNumber != "1600" || got.Components.Street != "Amphitheatre Parkway" ||
		got.Components.City != "Mountain View" || got.Components.State != "California" || got.Components.StateCode != "CA" ||
		got.Components.Country != "United States" || got.Components.CountryCode != "US" || got.Components.PostalCode != "94043" ||
		got.Components.County != "Santa Clara County" || got.Components.Neighborhood != "North Bayshore" ||
		got.Bounds == nil || got.Bounds.Northeast.Lat != 37.4238 || got.Bounds.Southwest.Lng != -122.0856 {
		t.Fatalf("geocode component/bounds mapping mismatch: %+v", got)
	}

	// Sublocality fallback and nil bounds when neither bounds nor viewport present.
	noBounds, err := provider.Geocode(t.Context(), "no-bounds")
	if err != nil || len(noBounds) != 1 || noBounds[0].Components.City != "Brooklyn" || noBounds[0].Bounds != nil {
		t.Fatalf("sublocality/no-bounds mismatch: %+v %v", noBounds, err)
	}

	// ReverseGeocode ZERO_RESULTS returns non-nil empty slice.
	rev, err := provider.ReverseGeocode(t.Context(), geolocation.Coordinates{Lat: 40.7128, Lng: -74.006})
	if err != nil || rev == nil || len(rev) != 0 {
		t.Fatalf("reverse geocode ZERO_RESULTS mismatch: %#v %v", rev, err)
	}

	// Error status mapping + zero credential leakage.
	for _, tc := range []struct {
		query string
		want  error
	}{
		{"rate-limit-query", geolocation.ErrRateLimit},
		{"rate-limit-daily", geolocation.ErrRateLimit},
		{"request-denied", google.ErrRequestDenied},
		{"http-500", geolocation.ErrUpstream},
		{"http-429", geolocation.ErrRateLimit},
		{"unknown-status", geolocation.ErrUpstream},
	} {
		_, err := provider.Geocode(t.Context(), tc.query)
		if !errors.Is(err, tc.want) || strings.Contains(err.Error(), testKey) {
			t.Fatalf("query %q: got err=%v want=%v", tc.query, err, tc.want)
		}
	}

	// HTTP 500 preserves status on vendorwire.Failure.
	var failure *vendorwire.Failure
	if _, err := provider.Geocode(t.Context(), "http-500"); !errors.As(err, &failure) || failure.Status != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 vendorwire.Failure, got %v", err)
	}

	// Timeout returns sanitized error without leaking API key.
	if _, err := provider.Geocode(t.Context(), "slow-timeout"); err == nil || strings.Contains(err.Error(), testKey) {
		t.Fatalf("timeout error leaked key or succeeded: %v", err)
	}

	// Autocomplete: config language fallback, limit slicing, options language override, ZERO_RESULTS, input validation.
	suggestions, err := provider.Autocomplete(t.Context(), "default-lang", geolocation.AutocompleteOptions{Limit: 2})
	if err != nil || len(suggestions) != 2 || suggestions[0].PlaceID != "p1" || suggestions[1].MainText != "C" {
		t.Fatalf("autocomplete limit/fallback mismatch: %+v %v", suggestions, err)
	}
	emptySug, err := provider.Autocomplete(t.Context(), "override-lang", geolocation.AutocompleteOptions{Language: "de"})
	if err != nil || emptySug == nil || len(emptySug) != 0 {
		t.Fatalf("autocomplete ZERO_RESULTS mismatch: %#v %v", emptySug, err)
	}
	if _, err := provider.Autocomplete(t.Context(), "   ", geolocation.AutocompleteOptions{}); !errors.Is(err, geolocation.ErrQuery) {
		t.Fatalf("expected ErrQuery on blank autocomplete input, got %v", err)
	}
	badCoord := geolocation.Coordinates{Lat: 91, Lng: 0}
	if _, err := provider.Autocomplete(t.Context(), "ok", geolocation.AutocompleteOptions{Location: &badCoord}); !errors.Is(err, geolocation.ErrCoordinates) {
		t.Fatalf("expected ErrCoordinates on invalid location bias, got %v", err)
	}

	// Timezone: valid OK with negative rawOffset + DST, rejects ZERO_RESULTS / INVALID_REQUEST / missing ID / invalid coords.
	tz, err := provider.Timezone(t.Context(), geolocation.Coordinates{Lat: 40.7128, Lng: -74.006})
	if err != nil || tz.ID != "America/New_York" || tz.Name != "Eastern Daylight Time" || tz.RawOffset != -18000 || tz.DSTOffset != 3600 {
		t.Fatalf("timezone mismatch: %+v %v", tz, err)
	}
	for _, pt := range []geolocation.Coordinates{{Lat: 0, Lng: 0}, {Lat: 1, Lng: 1}, {Lat: 2, Lng: 2}} {
		if _, err := provider.Timezone(t.Context(), pt); !errors.Is(err, geolocation.ErrUpstream) {
			t.Fatalf("timezone %+v should fail with ErrUpstream, got %v", pt, err)
		}
	}
	if _, err := provider.Timezone(t.Context(), geolocation.Coordinates{Lat: 200, Lng: 200}); !errors.Is(err, geolocation.ErrCoordinates) {
		t.Fatalf("invalid timezone coordinates should return ErrCoordinates, got %v", err)
	}

	// Zero-value Provider Timezone returns consistent missing-key + ConfigError.
	var zero google.Provider
	var setup *secrets.ConfigError
	if _, err := zero.Timezone(t.Context(), geolocation.Coordinates{Lat: 10, Lng: 10}); !errors.Is(err, geolocation.ErrMissingKey) || !errors.As(err, &setup) {
		t.Fatalf("zero-value Timezone should return ErrMissingKey + ConfigError, got %v", err)
	}

	// Distance: km default, miles conversion, zero for same point, invalid coords rejected.
	nyc := geolocation.Coordinates{Lat: 40.7128, Lng: -74.006}
	la := geolocation.Coordinates{Lat: 34.0522, Lng: -118.2437}
	km, err := provider.Distance(nyc, la, "")
	mi, errMi := provider.Distance(nyc, la, geolocation.Miles)
	same, errSame := provider.Distance(nyc, nyc, geolocation.Kilometres)
	if err != nil || errMi != nil || errSame != nil || km <= 3900 || km >= 4000 || mi <= 2400 || mi >= 2500 || same != 0 {
		t.Fatalf("distance mismatch: km=%v mi=%v same=%v errs=%v/%v/%v", km, mi, same, err, errMi, errSame)
	}
	if _, err := provider.Distance(geolocation.Coordinates{Lat: math.NaN()}, la, geolocation.Kilometres); !errors.Is(err, geolocation.ErrCoordinates) {
		t.Fatalf("NaN distance should return ErrCoordinates, got %v", err)
	}

	// Custom httpclient.Client does not inherit ambient GOOGLE_MAPS_API_KEY.
	t.Setenv("GOOGLE_MAPS_API_KEY", testKey)
	t.Setenv("GOOGLE_MAPS_BASE_URL", "")
	injected := &noopClient{}
	customProvider, err := google.New(google.Config{Client: injected})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := customProvider.Geocode(t.Context(), "Paris"); !errors.Is(err, geolocation.ErrMissingKey) || injected.calls != 0 {
		t.Fatalf("custom httpclient inherited ambient key: %v (calls=%d)", err, injected.calls)
	}

	// SecretDefinitions contract.
	defs := google.SecretDefinitions()
	if len(defs) != 1 || defs[0].Key != "GOOGLE_MAPS_API_KEY" || defs[0].Required == nil || !*defs[0].Required ||
		defs[0].HelpURL != "https://console.cloud.google.com/google/maps-apis/credentials" {
		t.Fatalf("unexpected Google geolocation secret definitions: %+v", defs)
	}
}
