package conformance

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

	"github.com/molecule-dev/molecule/go/bonds/geolocation/molecule"
	"github.com/molecule-dev/molecule/go/bonds/geolocation/nominatim"
	"github.com/molecule-dev/molecule/go/bonds/geolocation/photon"
	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestNominatimSearchReverseAndAutocomplete(t *testing.T) {
	const fixture = `{"place_id":12345678901,"lat":"59.44","lon":"24.75","display_name":"Go square, Tallinn, Estonia","name":"Go square","boundingbox":["59.43","59.45","24.7","24.8"],"address":{"house_number":"1","road":"Go street","town":"Tallinn","state":"Harjumaa","ISO3166-2-lvl4":"EE-37","country":"Estonia","country_code":"ee","postcode":"10111","suburb":"Go center"}}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.Method != http.MethodGet || q.Get("format") != "jsonv2" || q.Get("addressdetails") != "1" ||
			r.Header.Get("User-Agent") != "Molecule Go fixture" || q.Get("email") != "go-contact@example.invalid" {
			t.Error("Nominatim omitted required HTTP or reply metadata")
		}
		switch r.URL.Path {
		case "/search":
			switch q.Get("q") {
			case "Go Tallinn":
				if q.Get("limit") != "7" || q.Get("accept-language") != "en" || q.Get("countrycodes") != "ee" {
					t.Error("search options did not map to Nominatim parameters")
				}
			case "Go autocomplete":
				if q.Get("limit") != "3" || q.Get("accept-language") != "et" || q.Get("countrycodes") != "lv,ee" ||
					strings.Count(q.Get("viewbox"), ",") != 3 || q.Get("bounded") != "0" {
					t.Error("autocomplete failed to override language, countries or view box")
				}
			default:
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			_, _ = w.Write([]byte("[" + fixture + "]"))
		case "/reverse":
			if q.Get("lat") == "0" && q.Get("lon") == "0" {
				_, _ = w.Write([]byte(`{"error":"Unable to geocode"}`))
			} else if q.Get("lat") == "59.44" && q.Get("lon") == "24.75" {
				_, _ = w.Write([]byte(fixture))
			} else {
				t.Error("reverse request changed its coordinate")
			}
		default:
			t.Errorf("unexpected Nominatim fixture path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := nominatim.New(nominatim.Config{
		BaseURL: server.URL, UserAgent: "Molecule Go fixture", CountryCodes: []string{"EE"}, Language: "en",
		Limit: 7, Email: "go-contact@example.invalid",
	})
	if err != nil {
		t.Fatal(err)
	}
	results, err := provider.Geocode(t.Context(), "Go Tallinn")
	if err != nil || len(results) != 1 || results[0].PlaceID != "12345678901" || results[0].Components.City != "Tallinn" ||
		results[0].Components.StateCode != "37" || results[0].Components.CountryCode != "EE" ||
		results[0].Components.Neighborhood != "Go center" || results[0].Bounds == nil || results[0].Bounds.Northeast.Lng != 24.8 {
		t.Fatalf("Nominatim location, ID, view box or address changed: %v", err)
	}
	point := results[0].Coordinates
	reversed, err := provider.ReverseGeocode(t.Context(), point)
	if err != nil || len(reversed) != 1 || reversed[0].FormattedAddress != results[0].FormattedAddress {
		t.Fatalf("Nominatim reverse response changed: %v", err)
	}
	suggestions, err := provider.Autocomplete(t.Context(), "Go autocomplete", geolocation.AutocompleteOptions{
		Location: &point, RadiusMetres: 5000, Countries: []string{"LV", "EE"}, Language: "et", Limit: 3,
	})
	if err != nil || len(suggestions) != 1 || suggestions[0].MainText != "Go square" ||
		suggestions[0].SecondaryText != "Tallinn, Harjumaa, Estonia" || suggestions[0].Location == nil || *suggestions[0].Location != point {
		t.Fatalf("Nominatim suggestions lost their normalized presentation: %v", err)
	}
	if empty, err := provider.ReverseGeocode(t.Context(), geolocation.Coordinates{}); err != nil || len(empty) != 0 {
		t.Fatal("a Nominatim no-result response did not remain empty")
	}
	if _, err := provider.Geocode(t.Context(), "Go rate limit"); !errors.Is(err, geolocation.ErrRateLimit) {
		t.Fatal("upstream rate limiting was not classified")
	}
}

func TestPhotonCountryFilteringAndGeoJSON(t *testing.T) {
	const data = `{"features":[
		{"geometry":{"coordinates":[24.75,59.44]},"properties":{"name":["Go stop","different label"],"street":"Go street","housenumber":"1","city":"Tallinn","state":"Harjumaa","country":"Estonia","countrycode":"ee","osm_id":42,"osm_type":"N","extent":[24.7,59.45,24.8,59.43]}},
		{"geometry":{"coordinates":["24.10","56.95"]},"properties":{"name":"Go alternate","city":"Riga","countrycode":"LV"}},
		{"geometry":{"coordinates":[24.75,null]},"properties":{"countrycode":"EE"}}
	]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.Method != http.MethodGet || r.Header.Get("Accept") != "application/json" {
			t.Error("Photon request did not request JSON")
		}
		switch r.URL.Path {
		case "/api":
			if q.Get("countrycodes") != "" {
				t.Error("Photon country restriction was sent as an unsupported query parameter")
			}
			if q.Get("q") == "Go autocomplete" {
				if q.Get("lang") != "lv" || q.Get("limit") != "50" || q.Get("zoom") != "13" || q.Get("lat") != "59.44" || q.Get("lon") != "24.75" {
					t.Error("Photon autocomplete did not cap limit or derive zoom/location")
				}
			} else if q.Get("q") != "Go search" || q.Get("lang") != "et" || q.Get("limit") != "10" {
				t.Error("Photon search parameters changed")
			}
		case "/reverse":
			if q.Get("limit") != "1" || q.Get("lon") != "24.75" {
				t.Error("Photon reverse search changed its coordinate")
			}
		default:
			t.Errorf("unexpected Photon path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(data))
	}))
	defer server.Close()
	provider, err := photon.New(photon.Config{BaseURL: server.URL + "/", Language: "et", CountryCodes: []string{"ee"}})
	if err != nil {
		t.Fatal(err)
	}
	found, err := provider.Geocode(t.Context(), "Go search")
	if err != nil || len(found) != 1 || found[0].PlaceID != "photon:n42" || found[0].Bounds == nil ||
		found[0].Bounds.Northeast.Lat != 59.45 || found[0].FormattedAddress != "Go stop, 1 Go street, Tallinn, Harjumaa, Estonia" {
		t.Fatalf("Photon GeoJSON normalization or country filtering differed: %v", err)
	}
	point := found[0].Coordinates
	hints, err := provider.Autocomplete(t.Context(), "Go autocomplete", geolocation.AutocompleteOptions{
		Location: &point, Limit: 100, Countries: []string{"LV"}, Language: "lv", RadiusMetres: 5000,
	})
	if err != nil || len(hints) != 1 || hints[0].PlaceID != "photon:56.95,24.1" || hints[0].MainText != "Go alternate" || hints[0].SecondaryText != "Riga" {
		t.Fatalf("Photon autocomplete lost country override or fallback ID: %v", err)
	}
	reverse, err := provider.ReverseGeocode(t.Context(), point)
	if err != nil || len(reverse) != 2 {
		t.Fatalf("Photon reverse filtered distinct countries or accepted a malformed coordinate: %v", err)
	}
}

func TestMoleculeGeocodingHostedProtocol(t *testing.T) {
	const key = "go-hosted-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("Molecule geocoding omitted POST bearer auth")
		}
		switch r.URL.Path {
		case "/services/geocoding/geocode":
			var body struct {
				Address string `json:"address"`
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Address != "Go Tallinn" {
				t.Error("Molecule geocode changed the address")
			}
			_, _ = w.Write([]byte(`[{"lat":59.44,"lng":24.75,"formattedAddress":"Go Tallinn","components":{"city":"Tallinn","countryCode":"EE"}}]`))
		case "/services/geocoding/reverse":
			var query geolocation.Coordinates
			if json.NewDecoder(r.Body).Decode(&query) != nil || query.Lng != 24.75 {
				t.Error("Molecule reverse changed the coordinates")
			}
			if query.Lat == 59.45 {
				_, _ = w.Write([]byte(`[{"lat":59.45,"lng":24.75,"formattedAddress":"Go reverse","components":{"countryCode":"EE"}}]`))
				return
			}
			if query.Lat != 59.44 {
				t.Error("Molecule reverse changed the latitude")
			}
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"error":"go-upstream-diagnostic","errorKey":"broker.error.budgetExceeded"}`))
		default:
			t.Errorf("unexpected hosted path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := molecule.New(molecule.Config{APIKey: key, ServicesURL: server.URL + "/services"})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	service := geolocation.New(registry)
	if _, err := service.Geocode(t.Context(), "Go Tallinn"); !errors.Is(err, geolocation.ErrUnbonded) {
		t.Fatal("unconfigured geocoding service assumed a provider")
	}
	if err := service.SetProvider(provider); err != nil || !service.HasProvider() {
		t.Fatal("service could not bond Molecule geocoding")
	}
	if _, err := service.Autocomplete(t.Context(), "Go Tallinn", geolocation.AutocompleteOptions{}); !errors.Is(err, geolocation.ErrAutocomplete) {
		t.Fatal("optional autocomplete capability was assumed")
	}
	if _, err := service.Timezone(t.Context(), geolocation.Coordinates{}); !errors.Is(err, geolocation.ErrTimezone) {
		t.Fatal("optional timezone capability was assumed")
	}
	point, err := service.Geocode(t.Context(), "Go Tallinn")
	if err != nil || len(point) != 1 || point[0].Components.CountryCode != "EE" {
		t.Fatalf("Molecule results did not preserve normalized address: %v", err)
	}
	reverse, err := service.ReverseGeocode(t.Context(), geolocation.Coordinates{Lat: 59.45, Lng: 24.75})
	if err != nil || len(reverse) != 1 || reverse[0].FormattedAddress != "Go reverse" {
		t.Fatalf("hosted reverse lookup did not retain the normalized address: %v", err)
	}
	_, err = service.ReverseGeocode(t.Context(), point[0].Coordinates)
	var refusal *molecule.ServiceError
	if !errors.As(err, &refusal) || refusal.Status != http.StatusPaymentRequired || refusal.Key != "broker.error.budgetExceeded" ||
		strings.Contains(err.Error(), "go-upstream-diagnostic") {
		t.Fatal("hosted service refusal lost structured status or exposed raw provider data")
	}
	_, err = provider.Geocode(t.Context(), strings.Repeat("🏙", 151))
	if !errors.As(err, &refusal) || refusal.Status != http.StatusRequestEntityTooLarge {
		t.Fatal("hosted UTF-16 address length was not enforced")
	}
	_, err = provider.ReverseGeocode(t.Context(), geolocation.Coordinates{Lat: math.Inf(1)})
	if !errors.As(err, &refusal) || refusal.Status != http.StatusBadRequest {
		t.Fatal("out-of-range hosted coordinate reached the service")
	}
	distance, err := service.Distance(geolocation.Coordinates{}, geolocation.Coordinates{Lat: 1}, geolocation.Kilometres)
	if err != nil || distance < 111 || distance > 112 {
		t.Fatal("local geolocation distance did not use great-circle calculation")
	}
	t.Setenv("MOLECULE_API_KEY", "")
	unconfigured, err := molecule.New(molecule.Config{ServicesURL: server.URL + "/services"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = unconfigured.Geocode(t.Context(), "Go Tallinn")
	if !errors.As(err, &refusal) || refusal.Status != http.StatusUnauthorized || refusal.Key != "hostedServices.error.tokenInvalid" {
		t.Fatal("missing hosted credential was sent upstream or incorrectly classified")
	}
}

func TestMoleculeGeocodingCredentialScope(t *testing.T) {
	const key = "go-synthetic-hosted-geocoding"
	t.Setenv("MOLECULE_API_KEY", key)
	t.Setenv("MOLECULE_SERVICES_URL", "")
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/go-services/geocoding/geocode" || r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("hosted credential reached an unexpected route")
		}
		_, _ = w.Write([]byte(`[]`))
	}))
	defer server.Close()
	config := molecule.Config{ServicesURL: server.URL + "/go-services"}
	provider, err := molecule.New(config)
	if err != nil {
		t.Fatal("could not configure the hosted geocoding fixture")
	}
	var failure *molecule.ServiceError
	if _, err := provider.Geocode(t.Context(), "go-place"); !errors.As(err, &failure) || failure.Status != 401 || requests.Load() != 0 {
		t.Fatal("custom destination received an ambient hosted credential")
	}
	t.Setenv("MOLECULE_SERVICES_URL", config.ServicesURL+"/")
	provider, err = molecule.New(molecule.Config{})
	if err != nil {
		t.Fatal("could not configure the authorized hosted gateway")
	}
	if result, err := provider.Geocode(t.Context(), "go-place"); err != nil || result == nil || len(result) != 0 || requests.Load() != 1 {
		t.Fatal("hosted gateway did not use its bound credential or preserve an empty result")
	}
	config.APIKey = key
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%#v %#v", config, provider), key) {
		t.Fatal("hosted geocoding configuration exposed its credential")
	}
}

func TestOSMPublicGeocodingLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_GEOLOCATION_PUBLIC") != "1" {
		t.Skip("public low-volume geocoding checks are opt-in")
	}
	t.Run("Nominatim", func(t *testing.T) {
		provider, err := nominatim.New(nominatim.Config{
			BaseURL: "https://nominatim.openstreetmap.org", Timeout: 8 * time.Second, Limit: 1,
			UserAgent: "Molecule Go parity verification (https://github.com/molecule-dev/molecule)",
		})
		if err != nil {
			t.Fatal(err)
		}
		verifyPublicCity(t, provider)
	})
	t.Run("Photon", func(t *testing.T) {
		provider, err := photon.New(photon.Config{BaseURL: "https://photon.komoot.io", Timeout: 8 * time.Second, Limit: 1, Language: "en"})
		if err != nil {
			t.Fatal(err)
		}
		verifyPublicCity(t, provider)
	})
}

func verifyPublicCity(t *testing.T, provider geolocation.Provider) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 9*time.Second)
	defer cancel()
	results, err := provider.Geocode(ctx, "Tallinn, Estonia")
	if err != nil || len(results) == 0 || math.Abs(results[0].Lat-59.44) > .5 || math.Abs(results[0].Lng-24.75) > .5 {
		t.Fatalf("public geocode did not return the expected city: %v", err)
	}
}
