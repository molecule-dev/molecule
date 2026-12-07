// Package weather defines provider-neutral metric observations and forecasts.
package weather

import (
	"context"
	"errors"
	"time"
)

const Category = "weather"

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
