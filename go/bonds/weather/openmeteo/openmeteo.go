// Package openmeteo implements metric forecasts from Open-Meteo.
package openmeteo

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/weather"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	"github.com/molecule-dev/molecule/go/internal/weatherwire"
)

const hourlyFields = "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code"
const dailyFields = "temperature_2m_min,temperature_2m_max,apparent_temperature_min,apparent_temperature_max,relative_humidity_2m_mean,precipitation_sum,wind_speed_10m_max,wind_direction_10m_dominant,wind_gusts_10m_max,weather_code"

// Config selects the public service or a configured commercial endpoint.
type Config struct {
	BaseURL, APIKey, DefaultTimezone string
	Timeout                          time.Duration
	Client                           httpclient.Client
}

func (Config) String() string     { return "Open-Meteo provider configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	key, defaultZone string
	transport        vendorwire.Transport
}

func (Provider) String() string     { return "Open-Meteo weather provider" }
func (p Provider) GoString() string { return p.String() }

var _ weather.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	environmentEndpoint := os.Getenv("OPEN_METEO_BASE_URL")
	if config.BaseURL == "" {
		config.BaseURL = environmentEndpoint
	}
	if config.APIKey == "" {
		target, err := url.Parse(config.BaseURL)
		if err == nil && (environmentEndpoint != "" && config.BaseURL == environmentEndpoint || strings.EqualFold(target.Hostname(), "customer-api.open-meteo.com")) {
			config.APIKey = os.Getenv("OPEN_METEO_API_KEY")
		}
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.open-meteo.com/v1"
	}
	if config.DefaultTimezone == "" {
		config.DefaultTimezone = "auto"
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{key: config.APIKey, defaultZone: config.DefaultTimezone, transport: transport}, nil
}

type point[T, Number, Optional, Code any] struct {
	Time      T
	Temp      Number   `json:"temperature_2m"`
	Feels     Number   `json:"apparent_temperature"`
	Humidity  Number   `json:"relative_humidity_2m"`
	Rain      Number   `json:"precipitation"`
	Speed     Number   `json:"wind_speed_10m"`
	Direction Optional `json:"wind_direction_10m"`
	Gust      Optional `json:"wind_gusts_10m"`
	Code      Code     `json:"weather_code"`
}

type observation = point[string, *float64, *float64, *int]
type hours = point[[]string, []*float64, []*float64, []*int]

type days struct {
	Time      []string
	TempMin   []*float64 `json:"temperature_2m_min"`
	TempMax   []*float64 `json:"temperature_2m_max"`
	FeelsMin  []*float64 `json:"apparent_temperature_min"`
	FeelsMax  []*float64 `json:"apparent_temperature_max"`
	Humidity  []*float64 `json:"relative_humidity_2m_mean"`
	Rain      []*float64 `json:"precipitation_sum"`
	Speed     []*float64 `json:"wind_speed_10m_max"`
	Direction []*float64 `json:"wind_direction_10m_dominant"`
	Gust      []*float64 `json:"wind_gusts_10m_max"`
	Code      []*int     `json:"weather_code"`
}

type response struct {
	Timezone string
	Offset   int `json:"utc_offset_seconds"`
	Current  *observation
	Hourly   *hours
	Daily    *days
}

func (p *Provider) fetch(ctx context.Context, location weather.Location, granularity, fields string, forecastDays int) (response, error) {
	params, err := weatherwire.Coordinates(location, "latitude", "longitude")
	if err != nil {
		return response{}, err
	}
	if location.Timezone == "" {
		location.Timezone = p.defaultZone
	}
	params.Set("timezone", location.Timezone)
	params.Set(granularity, fields)
	if forecastDays > 0 {
		params.Set("forecast_days", strconv.Itoa(forecastDays))
	}
	if p.key != "" {
		params.Set("apikey", p.key)
	}
	result, _, err := vendorwire.Read[response](ctx, p.transport, "/forecast", params, nil, weather.ErrUpstream, weather.ErrRateLimit)
	if result.Timezone == "" {
		result.Timezone = location.Timezone
	}
	return result, err
}

func (r response) zone() *time.Location {
	if r.Timezone != "" && r.Timezone != "auto" {
		if local, err := time.LoadLocation(r.Timezone); err == nil {
			return local
		}
	}
	return time.FixedZone("Open-Meteo", r.Offset)
}

func timestamp(input string, zone *time.Location) (time.Time, error) {
	if parsed, err := time.Parse(time.RFC3339Nano, input); err == nil {
		return parsed.UTC(), nil
	}
	for _, layout := range []string{"2006-01-02T15:04", time.DateOnly} {
		if parsed, err := time.ParseInLocation(layout, input, zone); err == nil {
			return parsed.UTC(), nil
		}
	}
	return time.Time{}, errors.New("open-meteo: invalid forecast timestamp")
}

func observationAt(point observation, zone *time.Location) (weather.Observation, error) {
	if point.Temp == nil || point.Feels == nil || point.Humidity == nil || point.Rain == nil || point.Speed == nil || point.Code == nil {
		return weather.Observation{}, errors.New("open-meteo: missing required weather measurements")
	}
	when, err := timestamp(point.Time, zone)
	if err != nil {
		return weather.Observation{}, err
	}
	return weather.Observation{Time: when, TemperatureC: *point.Temp, FeelsLikeC: *point.Feels, Humidity: *point.Humidity,
		PrecipitationMm: *point.Rain, Wind: weather.Wind{SpeedKmh: *point.Speed, DirectionDeg: point.Direction, GustKmh: point.Gust},
		Code: *point.Code, Summary: SummarizeWMOCode(*point.Code)}, nil
}

// SummarizeWMOCode returns the locale-independent label for a WMO 4677 condition.
func SummarizeWMOCode(code int) string { return weatherwire.Summary(code) }

func pointerAt(values []*float64, index int) *float64 {
	if index < len(values) {
		return values[index]
	}
	return nil
}

func hourlyObservations(result response, count int) ([]weather.Observation, error) {
	list := make([]weather.Observation, 0)
	if result.Hourly == nil {
		return list, nil
	}
	hourly := result.Hourly
	limit := max(0, min(len(hourly.Time), count))
	if min(len(hourly.Temp), len(hourly.Feels), len(hourly.Humidity), len(hourly.Rain), len(hourly.Speed), len(hourly.Code)) < limit {
		return nil, errors.New("open-meteo: mismatched hourly weather series")
	}
	zone := result.zone()
	for index := range limit {
		value, err := observationAt(observation{Time: hourly.Time[index], Temp: hourly.Temp[index], Feels: hourly.Feels[index],
			Humidity: hourly.Humidity[index], Rain: hourly.Rain[index], Speed: hourly.Speed[index], Direction: pointerAt(hourly.Direction, index),
			Gust: pointerAt(hourly.Gust, index), Code: hourly.Code[index]}, zone)
		if err != nil {
			return nil, err
		}
		list = append(list, value)
	}
	return list, nil
}

func (p *Provider) Current(ctx context.Context, location weather.Location) (weather.Observation, error) {
	result, err := p.fetch(ctx, location, "current", hourlyFields, 0)
	if err != nil {
		return weather.Observation{}, err
	}
	if result.Current != nil {
		return observationAt(*result.Current, result.zone())
	}
	hourly, err := hourlyObservations(result, 1)
	if err != nil {
		return weather.Observation{}, err
	}
	if len(hourly) == 1 {
		return hourly[0], nil
	}
	return weather.Observation{}, errors.New("open-meteo: response did not contain a current weather observation")
}

func (p *Provider) Forecast(ctx context.Context, location weather.Location, count int) ([]weather.Daily, error) {
	if count == 0 {
		count = 7
	}
	count = min(16, max(1, count))
	result, err := p.fetch(ctx, location, "daily", dailyFields, count)
	if err != nil {
		return nil, err
	}
	list := make([]weather.Daily, 0)
	if result.Daily == nil {
		return list, nil
	}
	daily := result.Daily
	limit := min(len(daily.Time), count)
	if min(len(daily.TempMin), len(daily.TempMax), len(daily.FeelsMin), len(daily.FeelsMax), len(daily.Humidity), len(daily.Rain), len(daily.Speed), len(daily.Code)) < limit {
		return nil, errors.New("open-meteo: mismatched daily weather series")
	}
	zone := result.zone()
	for index := range limit {
		if daily.TempMin[index] == nil || daily.TempMax[index] == nil || daily.FeelsMin[index] == nil || daily.FeelsMax[index] == nil ||
			daily.Humidity[index] == nil || daily.Rain[index] == nil || daily.Speed[index] == nil || daily.Code[index] == nil {
			return nil, errors.New("open-meteo: missing required daily weather measurements")
		}
		when, err := timestamp(daily.Time[index], zone)
		if err != nil {
			return nil, err
		}
		code := *daily.Code[index]
		list = append(list, weather.Daily{Date: when, TemperatureMinC: *daily.TempMin[index], TemperatureMaxC: *daily.TempMax[index],
			FeelsLikeMinC: *daily.FeelsMin[index], FeelsLikeMaxC: *daily.FeelsMax[index], Humidity: *daily.Humidity[index], PrecipitationMm: *daily.Rain[index],
			Wind: weather.Wind{SpeedKmh: *daily.Speed[index], DirectionDeg: pointerAt(daily.Direction, index), GustKmh: pointerAt(daily.Gust, index)},
			Code: code, Summary: SummarizeWMOCode(code)})
	}
	return list, nil
}

func (p *Provider) Hourly(ctx context.Context, location weather.Location, count int) ([]weather.Observation, error) {
	if count == 0 {
		count = 24
	}
	count = min(16*24, max(1, count))
	result, err := p.fetch(ctx, location, "hourly", hourlyFields, (count+23)/24)
	if err != nil {
		return nil, err
	}
	return hourlyObservations(result, count)
}
