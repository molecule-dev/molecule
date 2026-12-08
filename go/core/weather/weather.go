// Package weather defines provider-neutral metric observations and forecasts.
package weather

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "weather"

var ErrUnbonded = errors.New("weather provider is not configured")

// SetProvider installs the default provider in an application registry.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider returns the default provider or ErrUnbonded.
func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

// HasProvider reports whether the app has a default provider.
func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

// GetCurrent returns the latest metric observation.
func GetCurrent(ctx context.Context, registry *bond.Registry, location Location) (Observation, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Observation{}, err
	}
	return provider.Current(ctx, location)
}

// GetForecast returns daily forecasts. Zero days uses the provider default.
func GetForecast(ctx context.Context, registry *bond.Registry, location Location, days int) ([]Daily, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Forecast(ctx, location, days)
}

// GetHourly returns hourly forecasts. Zero hours uses the provider default.
func GetHourly(ctx context.Context, registry *bond.Registry, location Location, hours int) ([]Observation, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Hourly(ctx, location, hours)
}

var (
	ErrLocation  = errors.New("weather: invalid latitude or longitude")
	ErrUpstream  = errors.New("weather: upstream request failed")
	ErrRateLimit = errors.New("weather: vendor rate limit")
)

// Location is a geographic point and optional IANA timezone override.
type Location struct {
	Lat      float64 `json:"lat"`
	Lon      float64 `json:"lon"`
	Timezone string  `json:"timezone,omitempty"`
}

// Wind holds wind speeds in kilometres per hour and a nullable direction.
type Wind struct {
	SpeedKmh     float64  `json:"speedKmh"`
	DirectionDeg *float64 `json:"directionDeg"`
	GustKmh      *float64 `json:"gustKmh,omitempty"`
}

// Observation contains metric weather values and the WMO condition.
type Observation struct {
	Time            time.Time `json:"time"`
	TemperatureC    float64   `json:"temperatureC"`
	FeelsLikeC      float64   `json:"feelsLikeC"`
	Humidity        float64   `json:"humidity"`
	PrecipitationMm float64   `json:"precipitationMm"`
	Wind            Wind      `json:"wind"`
	Code            int       `json:"code"`
	Summary         string    `json:"summary"`
}

// Daily describes the temperature range and totals for a forecast day.
type Daily struct {
	Date            time.Time `json:"date"`
	TemperatureMinC float64   `json:"temperatureMinC"`
	TemperatureMaxC float64   `json:"temperatureMaxC"`
	FeelsLikeMinC   float64   `json:"feelsLikeMinC"`
	FeelsLikeMaxC   float64   `json:"feelsLikeMaxC"`
	Humidity        float64   `json:"humidity"`
	PrecipitationMm float64   `json:"precipitationMm"`
	Wind            Wind      `json:"wind"`
	Code            int       `json:"code"`
	Summary         string    `json:"summary"`
}

// Provider retrieves current and forecast weather.
// A zero day or hour count requests the provider default.
type Provider interface {
	Current(context.Context, Location) (Observation, error)
	Forecast(context.Context, Location, int) ([]Daily, error)
	Hourly(context.Context, Location, int) ([]Observation, error)
}
