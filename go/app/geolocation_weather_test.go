package app

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/weather"
)

type stubGeolocationProvider struct{}

func (stubGeolocationProvider) Geocode(_ context.Context, address string) ([]geolocation.Result, error) {
	return []geolocation.Result{{FormattedAddress: "Stub: " + address, Coordinates: geolocation.Coordinates{Lat: 37.7749, Lng: -122.4194}}}, nil
}

func (stubGeolocationProvider) ReverseGeocode(_ context.Context, point geolocation.Coordinates) ([]geolocation.Result, error) {
	return []geolocation.Result{{FormattedAddress: "Reverse Stub", Coordinates: point}}, nil
}

func (stubGeolocationProvider) Distance(_, _ geolocation.Coordinates, _ geolocation.DistanceUnit) (float64, error) {
	return 42.5, nil
}

type stubWeatherProvider struct{}

func (stubWeatherProvider) Current(_ context.Context, loc weather.Location) (weather.Observation, error) {
	return weather.Observation{
		Time:         time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC),
		TemperatureC: 21.5,
		Summary:      "Clear at " + loc.Timezone,
	}, nil
}

func (stubWeatherProvider) Forecast(_ context.Context, _ weather.Location, _ int) ([]weather.Daily, error) {
	return []weather.Daily{{TemperatureMinC: 14, TemperatureMaxC: 23, Summary: "Sunny"}}, nil
}

func (stubWeatherProvider) Hourly(_ context.Context, _ weather.Location, _ int) ([]weather.Observation, error) {
	return []weather.Observation{{TemperatureC: 20, Summary: "Clear"}}, nil
}

func TestAppGeolocationAndWeatherConfigWiring(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()

	// Configured Geolocation and Weather providers are registered into the app-scoped bond registry.
	pool, err := sqlite.Open(ctx, filepath.Join(dir, "geo-weather.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	application, err := New(ctx, Config{
		Database:           pool,
		JWTSecret:          strings.Repeat("g", 40),
		Resources:          []Resource{ResourceUser},
		Geolocation:        stubGeolocationProvider{},
		Weather:            stubWeatherProvider{},
		RequiredSingletons: []string{geolocation.Category, weather.Category},
	})
	if err != nil {
		_ = pool.Close()
		t.Fatalf("app.New failed with Geolocation and Weather configured: %v", err)
	}
	t.Cleanup(func() { _ = application.Close() })

	geoSvc := geolocation.New(application.Registry())
	if !geoSvc.HasProvider() {
		t.Fatal("Geolocation provider was not registered on app registry")
	}
	geoResults, err := geoSvc.Geocode(ctx, "San Francisco")
	if err != nil || len(geoResults) != 1 || geoResults[0].FormattedAddress != "Stub: San Francisco" {
		t.Fatalf("Geolocation provider invocation mismatch: %+v %v", geoResults, err)
	}

	if !weather.HasProvider(application.Registry()) {
		t.Fatal("Weather provider was not registered on app registry")
	}
	obs, err := weather.GetCurrent(ctx, application.Registry(), weather.Location{Lat: 37.7749, Lon: -122.4194, Timezone: "America/Los_Angeles"})
	if err != nil || obs.TemperatureC != 21.5 || obs.Summary != "Clear at America/Los_Angeles" {
		t.Fatalf("Weather provider invocation mismatch: %+v %v", obs, err)
	}

	// Omitting Geolocation and Weather leaves both unbonded and fails RequiredSingletons validation.
	pool2, err := sqlite.Open(ctx, filepath.Join(dir, "geo-weather-unbonded.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := New(ctx, Config{
		Database:           pool2,
		JWTSecret:          strings.Repeat("g", 40),
		Resources:          []Resource{ResourceUser},
		RequiredSingletons: []string{geolocation.Category, weather.Category},
	}); err == nil {
		_ = pool2.Close()
		t.Fatal("app.New succeeded when required Geolocation and Weather providers were omitted")
	}
	_ = pool2.Close()

	pool3, err := sqlite.Open(ctx, filepath.Join(dir, "geo-weather-optional.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	optionalApp, err := New(ctx, Config{
		Database:  pool3,
		JWTSecret: strings.Repeat("g", 40),
		Resources: []Resource{ResourceUser},
	})
	if err != nil {
		_ = pool3.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = optionalApp.Close() })
	if geolocation.New(optionalApp.Registry()).HasProvider() || weather.HasProvider(optionalApp.Registry()) {
		t.Fatal("unconfigured Geolocation or Weather should not be bonded")
	}
}
