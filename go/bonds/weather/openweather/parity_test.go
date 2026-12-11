package openweather_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/weather/openweather"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/weather"
)

type spyClient struct{ calls int }

func (s *spyClient) Do(_ context.Context, _ httpclient.Request) (httpclient.Response, error) {
	s.calls++
	return httpclient.Response{Status: http.StatusOK, Body: []byte(`{}`)}, nil
}

func TestOpenWeatherDefaultsEmptyBlocksAndCustomClientScope(t *testing.T) {
	// Custom httpclient.Client must never inherit ambient OPENWEATHER_API_KEY and must return ErrMissingKey + ConfigError.
	t.Setenv("OPENWEATHER_API_KEY", "go-ambient-owm-key")
	t.Setenv("OPENWEATHER_BASE_URL", "")
	spy := &spyClient{}
	unscoped, err := openweather.New(openweather.Config{Client: spy})
	if err != nil {
		t.Fatal(err)
	}
	_, err = unscoped.Current(t.Context(), weather.Location{Lat: 40.71, Lon: -74.0})
	var setup *secrets.ConfigError
	if !errors.Is(err, openweather.ErrMissingKey) || !errors.As(err, &setup) ||
		setup.StatusCode() != http.StatusServiceUnavailable || setup.ErrorKey() != "config.notConfigured" ||
		!strings.Contains(setup.Error(), "https://home.openweathermap.org/api_keys") || spy.calls != 0 {
		t.Fatalf("custom client inherited ambient key or lacked actionable ConfigError: err=%v calls=%d", err, spy.calls)
	}

	// Build 8 daily and 48 hourly entries to verify default slicing (7 days, 24 hours), empty blocks, and explicit key precedence.
	dailyRows := make([]map[string]any, 8)
	for i := range dailyRows {
		dailyRows[i] = map[string]any{
			"dt":         1746100800 + i*86400,
			"temp":       map[string]any{"min": 10.0, "max": 20.0},
			"feels_like": map[string]any{"morn": 9.0, "day": 19.0, "eve": 15.0, "night": 11.0},
			"humidity":   60,
			"wind_speed": 4.0,
			"weather":    []map[string]any{{"id": 800}},
		}
	}
	hourlyRows := make([]map[string]any, 48)
	for i := range hourlyRows {
		hourlyRows[i] = map[string]any{
			"dt":         1746105600 + i*3600,
			"temp":       18.0,
			"feels_like": 17.5,
			"humidity":   62,
			"wind_speed": 3.0,
			"weather":    []map[string]any{{"id": 801}},
		}
	}

	var emptyMode bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("appid") != "go-explicit-key" {
			t.Errorf("expected explicit key to override env key, got %q", r.URL.Query().Get("appid"))
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if emptyMode {
			_, _ = w.Write([]byte(`{"lat":0,"lon":0}`))
			return
		}
		switch r.URL.Query().Get("exclude") {
		case "current,minutely,hourly":
			_ = json.NewEncoder(w).Encode(map[string]any{"daily": dailyRows})
		case "current,minutely,daily":
			_ = json.NewEncoder(w).Encode(map[string]any{"hourly": hourlyRows})
		default:
			_, _ = w.Write([]byte(`{"lat":0,"lon":0}`))
		}
	}))
	defer server.Close()

	provider, err := openweather.New(openweather.Config{APIKey: "go-explicit-key", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	loc := weather.Location{Lat: 40.71, Lon: -74.0}

	// Default Forecast slices 8 -> 7 days; default Hourly slices 48 -> 24 hours.
	days, err := provider.Forecast(t.Context(), loc, 0)
	if err != nil || len(days) != 7 {
		t.Fatalf("expected 7 default forecast days, got %d err=%v", len(days), err)
	}
	hours, err := provider.Hourly(t.Context(), loc, 0)
	if err != nil || len(hours) != 24 {
		t.Fatalf("expected 24 default hourly entries, got %d err=%v", len(hours), err)
	}

	// Absent daily/hourly return non-nil empty slices; absent current+hourly returns error.
	emptyMode = true
	if emptyDays, err := provider.Forecast(t.Context(), loc, 5); err != nil || emptyDays == nil || len(emptyDays) != 0 {
		t.Fatalf("expected non-nil empty daily slice, got %#v err=%v", emptyDays, err)
	}
	if emptyHours, err := provider.Hourly(t.Context(), loc, 5); err != nil || emptyHours == nil || len(emptyHours) != 0 {
		t.Fatalf("expected non-nil empty hourly slice, got %#v err=%v", emptyHours, err)
	}
	if _, err := provider.Current(t.Context(), loc); err == nil {
		t.Fatal("Current should fail when both current and hourly blocks are absent")
	}
}
