package openmeteo_test

import (
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/weather/openmeteo"
	"github.com/molecule-dev/molecule/go/core/weather"
)

func TestOpenMeteoProtocol(t *testing.T) {
	const hourly = `{"time":["2025-01-02T00:00","2025-01-02T01:00"],"temperature_2m":[5,7],"apparent_temperature":[1,2],"relative_humidity_2m":[65,67],"precipitation":[0,0.2],"wind_speed_10m":[4,6],"wind_direction_10m":[null,0],"wind_gusts_10m":[null,10],"weather_code":[0,61]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if r.URL.Path != "/v1/forecast" || params.Get("latitude") != "59.43" || params.Get("longitude") != "24.75" ||
			params.Get("timezone") != "Europe/Tallinn" || params.Get("apikey") != "fixture" {
			t.Error("Open-Meteo location or authentication was not passed through")
			w.WriteHeader(400)
			return
		}
		if params.Get("current") != "" {
			_, _ = w.Write([]byte(`{"timezone":"Europe/Tallinn","hourly":` + hourly + `}`))
			return
		}
		if params.Get("hourly") != "" {
			if params.Get("forecast_days") != "1" {
				t.Error("Open-Meteo hourly request selected an unexpected number of days")
			}
			_, _ = w.Write([]byte(`{"timezone":"Europe/Tallinn","hourly":` + hourly + `}`))
			return
		}
		if params.Get("daily") == "" || params.Get("forecast_days") != "2" {
			t.Error("Open-Meteo daily request did not forward its forecast limit")
		}
		_, _ = w.Write([]byte(`{"timezone":"Europe/Tallinn","daily":{"time":["2025-01-02"],"temperature_2m_min":[1],"temperature_2m_max":[8],"apparent_temperature_min":[-1],"apparent_temperature_max":[5],"relative_humidity_2m_mean":[70],"precipitation_sum":[2],"wind_speed_10m_max":[8],"wind_direction_10m_dominant":[90],"weather_code":[48]}}`))
	}))
	defer srv.Close()
	provider, err := openmeteo.New(openmeteo.Config{BaseURL: srv.URL + "/v1", APIKey: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	location := weather.Location{Lat: 59.43, Lon: 24.75, Timezone: "Europe/Tallinn"}
	want := time.Date(2025, 1, 1, 22, 0, 0, 0, time.UTC)
	current, err := provider.Current(t.Context(), location)
	if err != nil || !current.Time.Equal(want) || current.TemperatureC != 5 || current.Wind.DirectionDeg != nil || current.Wind.GustKmh != nil {
		t.Fatalf("Open-Meteo current fallback lost local timestamp or missing fields: %+v %v", current, err)
	}
	observations, err := provider.Hourly(t.Context(), location, 2)
	if err != nil || len(observations) != 2 || observations[1].Code != 61 || observations[1].Summary != "Light rain" || observations[1].Wind.GustKmh == nil || *observations[1].Wind.GustKmh != 10 {
		t.Fatalf("Open-Meteo hourly series did not normalize: %+v %v", observations, err)
	}
	forecast, err := provider.Forecast(t.Context(), location, 2)
	if err != nil || len(forecast) != 1 || !forecast[0].Date.Equal(want) || forecast[0].TemperatureMinC != 1 || forecast[0].TemperatureMaxC != 8 || forecast[0].Summary != "Fog" {
		t.Fatalf("Open-Meteo daily series did not normalize: %+v %v", forecast, err)
	}
}

func TestOpenMeteoMeasurementAndScopedCredentialContract(t *testing.T) {
	key := rand.Text()
	t.Setenv("OPEN_METEO_API_KEY", key)
	const valid = `{"timezone":"UTC","current":{"time":"2026-05-04T10:00","temperature_2m":0,"apparent_temperature":0,"relative_humidity_2m":0,"precipitation":0,"wind_speed_10m":0,"wind_direction_10m":0,"weather_code":0}}`
	commercial := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("apikey") != key || r.URL.Query().Get("timezone") != "UTC" || r.URL.Query().Get("current") == "" {
			t.Error("configured weather endpoint did not receive its scoped options")
		}
		_, _ = w.Write([]byte(valid))
	}))
	defer commercial.Close()
	t.Setenv("OPEN_METEO_BASE_URL", commercial.URL+"/v1")
	config := openmeteo.Config{DefaultTimezone: "UTC"}
	p, err := openmeteo.New(config)
	if err != nil {
		t.Fatal(err)
	}
	point, err := p.Current(t.Context(), weather.Location{})
	if err != nil || point.TemperatureC != 0 || point.Humidity != 0 || point.Code != 0 || point.Wind.DirectionDeg == nil || *point.Wind.DirectionDeg != 0 || point.Wind.GustKmh != nil {
		t.Fatal("valid zero readings or optional missing gusts were lost")
	}
	config.APIKey = key
	if formatted := fmt.Sprintf("%v %+v %#v %v %+v %#v", config, config, config, p, p, p); strings.Contains(formatted, key) {
		t.Fatal("Open-Meteo configuration exposed its credential through formatting")
	}
	wrongHost := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("apikey") {
			t.Error("a separately configured weather endpoint received the environment credential")
		}
		if r.URL.Query().Get("current") != "" {
			_, _ = w.Write([]byte(strings.Replace(valid, `"temperature_2m":0`, `"temperature_2m":null`, 1)))
			return
		}
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer wrongHost.Close()
	other, err := openmeteo.New(openmeteo.Config{BaseURL: wrongHost.URL + "/v1"})
	if err != nil {
		t.Fatal(err)
	}
	if result, err := other.Current(t.Context(), weather.Location{}); err == nil || !result.Time.IsZero() {
		t.Fatal("a missing required measurement was presented as an observed zero")
	}
	if _, err := other.Hourly(t.Context(), weather.Location{}, 4); !errors.Is(err, weather.ErrRateLimit) || strings.Contains(err.Error(), key) {
		t.Fatal("weather errors lost rate-limit semantics or included a credential")
	}
	if openmeteo.SummarizeWMOCode(0) != "Clear sky" || openmeteo.SummarizeWMOCode(99) != "Thunderstorm with hail" || openmeteo.SummarizeWMOCode(1000) != "Unknown" {
		t.Fatal("the exported WMO condition mapping changed")
	}
}

func TestOpenMeteoLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for public weather verification")
	}
	provider, err := openmeteo.New(openmeteo.Config{})
	if err != nil {
		t.Fatal("invalid live weather configuration")
	}
	location := weather.Location{Lat: 59.43, Lon: 24.75, Timezone: "Europe/Tallinn"}
	current, err := provider.Current(t.Context(), location)
	if err != nil || current.Time.IsZero() || current.Humidity < 0 || current.Humidity > 100 || current.Summary == "" {
		t.Fatalf("live current observation did not match the contract: %v", err)
	}
	daily, err := provider.Forecast(t.Context(), location, 2)
	if err != nil || len(daily) != 2 || !daily[0].Date.Before(daily[1].Date) || daily[0].TemperatureMinC > daily[0].TemperatureMaxC {
		t.Fatalf("live daily forecast did not match the contract: %v", err)
	}
	hourly, err := provider.Hourly(t.Context(), location, 3)
	if err != nil || len(hourly) != 3 || !hourly[0].Time.Before(hourly[1].Time) || hourly[2].Summary == "" {
		t.Fatalf("live hourly forecast did not match the contract: %v", err)
	}
}
