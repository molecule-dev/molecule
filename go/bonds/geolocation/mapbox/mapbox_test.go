package mapbox

import (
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

	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestMapboxCredentialAndOptionalWireFields(t *testing.T) {
	const fixture = "go-mapbox-key-fixture"
	const rotated = "go-mapbox-key-rotation"
	t.Setenv("MAPBOX_ACCESS_TOKEN", fixture)
	var requests, redirected atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer destination.Close()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		query := r.URL.Query()
		if query.Get("access_token") != rotated {
			t.Error("Mapbox did not use the current token at the configured endpoint")
		}
		if query.Get("q") == "go redirect" {
			http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
			return
		}
		switch r.URL.Path {
		case "/search/geocode/v6/forward":
			if query.Get("language") != "en" || query.Get("country") != "us" {
				t.Error("Mapbox forward geocoding lost its defaults")
			}
			fmt.Fprint(w, `{"features":[
				{"properties":{"name":"go-name","full_address":"","place_formatted":"go-fallback","context":{"street":{"name":""},"address":{"name":"unused","address_number":"","street_number":"42"}}},"geometry":{"coordinates":[-179,37.5]},"bbox":[178,37,-178,38]},
				{"properties":{"name":"go-invalid"},"geometry":{"coordinates":[null,37.5]}},
				{"properties":{"name":"go-bounds"},"geometry":{"coordinates":[-179,37.5]},"bbox":[null,37,-178,38]}
			]}`)
		case "/search/searchbox/v1/suggest":
			if query.Has("language") || query.Get("limit") != "0" || query.Get("country") != "us" {
				t.Error("Mapbox autocomplete lost an explicit zero or an empty language override")
			}
			fmt.Fprint(w, `{"suggestions":[{"mapbox_id":"go-place","name":"go-name","place_formatted":"","full_address":null}]}`)
		default:
			t.Error("Mapbox used an unexpected resource")
			w.WriteHeader(404)
		}
	}))
	defer upstream.Close()
	t.Setenv("MAPBOX_BASE_URL", upstream.URL+"/")
	client, err := New(Config{Country: "us", Language: "en"})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MAPBOX_ACCESS_TOKEN", rotated)
	rows, err := client.Geocode(t.Context(), "go query")
	if err != nil || len(rows) != 2 || rows[0].FormattedAddress != "" || rows[0].Components.Street != "" ||
		rows[0].Components.StreetNumber != "" || rows[0].Bounds == nil || rows[0].Bounds.Northeast.Lng != -178 || rows[1].Bounds != nil {
		t.Fatalf("Mapbox geocoding lost empty values, antimeridian bounds, or invalid coordinate handling: %v", err)
	}
	suggestions, err := client.Autocomplete(t.Context(), "go prediction", geolocation.AutocompleteOptions{LimitSet: true, LanguageSet: true})
	if err != nil || len(suggestions) != 1 || suggestions[0].SecondaryText != "" || suggestions[0].Description != "" {
		t.Fatalf("Mapbox suggestion fallback did not distinguish empty from absent: %v", err)
	}
	_, err = client.Geocode(t.Context(), "go redirect")
	var failure *vendorwire.Failure
	if !errors.As(err, &failure) || failure.Status != http.StatusTemporaryRedirect || redirected.Load() != 0 || requests.Load() != 3 {
		t.Fatal("Mapbox followed a redirect with query credentials or retried")
	}
	other, err := New(Config{BaseURL: destination.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.Geocode(t.Context(), "go query"); !errors.Is(err, geolocation.ErrMissingKey) || redirected.Load() != 0 {
		t.Fatal("Mapbox sent the process token to an unrelated endpoint")
	}
	config := Config{AccessToken: fixture, BaseURL: upstream.URL}
	configured, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), fixture) || strings.Contains(fmt.Sprintf("%v %#v %#v", config, config, configured), fixture) {
		t.Fatal("Mapbox configuration leaked a token")
	}
	if definitions := SecretDefinitions(); len(definitions) != 1 || definitions[0].Key != "MAPBOX_ACCESS_TOKEN" || definitions[0].HelpURL == "" {
		t.Fatal("Mapbox did not declare its required secret")
	}
}

func TestMapboxGeocodingLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" || os.Getenv("MAPBOX_ACCESS_TOKEN") == "" {
		t.Skip("requires an opted-in Mapbox credential")
	}
	client, err := New(Config{Language: "en", Country: "us"})
	if err != nil {
		t.Fatal("invalid Mapbox configuration")
	}
	publicPoint := geolocation.Coordinates{Lat: 37.7793, Lng: -122.4193}
	t.Run("forward", func(t *testing.T) {
		rows, err := client.Geocode(t.Context(), "San Francisco City Hall, California")
		if err != nil || len(rows) == 0 || math.Abs(rows[0].Lat-publicPoint.Lat) > 0.1 || math.Abs(rows[0].Lng-publicPoint.Lng) > 0.1 {
			t.Fatalf("Mapbox did not locate the public landmark: %v", err)
		}
	})
	t.Run("reverse", func(t *testing.T) {
		rows, err := client.ReverseGeocode(t.Context(), publicPoint)
		if err != nil || len(rows) == 0 || rows[0].FormattedAddress == "" || rows[0].Components.CountryCode != "US" {
			t.Fatalf("Mapbox did not return a US address for the public coordinates: %v", err)
		}
	})
	t.Run("autocomplete", func(t *testing.T) {
		rows, err := client.Autocomplete(t.Context(), "Golden Gate Bridge", geolocation.AutocompleteOptions{Location: &publicPoint, Limit: 2, SessionToken: uuid.New()})
		if err != nil || len(rows) == 0 || rows[0].PlaceID == "" || !strings.Contains(strings.ToLower(rows[0].Description), "golden gate") {
			t.Fatalf("Mapbox did not autocomplete the public landmark: %v", err)
		}
	})
}
