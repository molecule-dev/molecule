package openweather_test

import (
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/weather/openweather"
	"github.com/molecule-dev/molecule/go/core/weather"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestOneCallProtocol(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if r.URL.Path != "/data/3.0/onecall" || params.Get("lat") != "59.43" || params.Get("lon") != "24.75" ||
			params.Get("units") != "metric" || params.Get("appid") != "fixture" {
			t.Error("One Call request did not match its contract")
			w.WriteHeader(400)
			return
		}
		switch params.Get("exclude") {
		case "minutely,hourly,daily":
			_, _ = w.Write([]byte(`{"hourly":[{"dt":1735776000,"temp":3.5,"feels_like":1,"humidity":87,"wind_speed":3,"wind_gust":5,"weather":[{"id":502}],"rain":{"1h":0.6},"snow":{"1h":0.2}}]}`))
		case "current,minutely,hourly":
			_, _ = w.Write([]byte(`{"daily":[{"dt":1735776000,"temp":{"min":0,"max":5},"feels_like":{"morn":-4,"day":2,"eve":-1,"night":-3},"humidity":80,"wind_speed":5,"wind_deg":0,"weather":[{"id":615}],"rain":2,"snow":1}]}`))
		case "current,minutely,daily":
			_, _ = w.Write([]byte(`{"hourly":[{"dt":1735776000,"temp":3,"wind_speed":1},{"dt":1735779600,"temp":4,"wind_speed":2}]}`))
		default:
			t.Error("unexpected One Call exclusion set")
			w.WriteHeader(400)
		}
	}))
	defer srv.Close()
	provider, err := openweather.New(openweather.Config{APIKey: "fixture", BaseURL: srv.URL + "/data/3.0"})
	if err != nil {
		t.Fatal(err)
	}
	location := weather.Location{Lat: 59.43, Lon: 24.75}
	current, err := provider.Current(t.Context(), location)
	if err != nil || current.TemperatureC != 3.5 || current.Code != 65 || current.Wind.DirectionDeg != nil || current.Wind.GustKmh == nil || *current.Wind.GustKmh != 18 ||
		math.Abs(current.Wind.SpeedKmh-10.8) > 1e-8 || math.Abs(current.PrecipitationMm-0.8) > 1e-8 || current.Time.Unix() != 1735776000 {
		t.Fatalf("current fallback or units did not normalize: %+v %v", current, err)
	}
	forecast, err := provider.Forecast(t.Context(), location, 5)
	if err != nil || len(forecast) != 1 || forecast[0].FeelsLikeMinC != -4 || forecast[0].FeelsLikeMaxC != 2 || forecast[0].Code != 67 ||
		forecast[0].PrecipitationMm != 3 || forecast[0].Wind.DirectionDeg == nil || *forecast[0].Wind.DirectionDeg != 0 {
		t.Fatalf("daily units or feels-like extrema did not normalize: %+v %v", forecast, err)
	}
	observations, err := provider.Hourly(t.Context(), location, 1)
	if err != nil || len(observations) != 1 || observations[0].Code != 0 || observations[0].Summary != "Clear sky" {
		t.Fatalf("requested hourly limit was ignored: %+v %v", observations, err)
	}
	if _, err = provider.Current(t.Context(), weather.Location{Lat: math.Inf(1)}); !errors.Is(err, weather.ErrLocation) {
		t.Fatal("nonfinite location reached the vendor")
	}
}

func TestOneCallErrorsAreSanitized(t *testing.T) {
	const dummyKey = "fixture-key-do-not-include"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(dummyKey))
	}))
	defer srv.Close()
	provider, err := openweather.New(openweather.Config{APIKey: dummyKey, BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = provider.Current(t.Context(), weather.Location{}); !errors.Is(err, weather.ErrRateLimit) || strings.Contains(err.Error(), dummyKey) {
		t.Fatal("One Call copied a vendor response or lost its error class")
	}
}

func TestOpenWeatherLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_OPENWEATHER_ONECALL") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_OPENWEATHER_ONECALL=1 when One Call 3.0 access is configured")
	}
	key := os.Getenv("OPENWEATHER_API_KEY")
	if key == "" {
		t.Skip("credential binding is absent")
	}
	provider, err := openweather.New(openweather.Config{APIKey: key})
	if err != nil {
		t.Fatal("invalid live weather configuration")
	}
	location := weather.Location{Lat: 59.43, Lon: 24.75}
	current, err := provider.Current(t.Context(), location)
	if err != nil || current.Time.IsZero() || current.Humidity < 0 || current.Humidity > 100 || current.Summary == "" {
		t.Fatalf("live weather observation did not match the contract: %v", err)
	}
}

// TestOpenWeatherCurrentProductCredentialLive verifies the standard weather
// credential separately when the account does not subscribe to One Call.
func TestOpenWeatherCurrentProductCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for the standard current weather credential probe")
	}
	key := os.Getenv("OPENWEATHER_API_KEY")
	if key == "" {
		t.Skip("credential binding is absent")
	}
	transport, err := vendorwire.New("https://api.openweathermap.org/data/2.5", 0, nil)
	if err != nil {
		t.Fatal("could not initialize public weather credential check")
	}
	type result struct {
		Main struct {
			Temp *float64
		}
	}
	params := url.Values{"lat": {"59.43"}, "lon": {"24.75"}, "appid": {key}, "units": {"metric"}}
	data, _, err := vendorwire.Read[result](t.Context(), transport, "/weather", params, nil, weather.ErrUpstream, weather.ErrRateLimit)
	if err != nil || data.Main.Temp == nil {
		t.Fatalf("standard weather credential probe failed: %v", err)
	}
}
