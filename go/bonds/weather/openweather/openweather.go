// Package openweather implements OpenWeather One Call metric forecasts.
package openweather

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/weather"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	"github.com/molecule-dev/molecule/go/internal/weatherwire"
)

type Config struct {
	APIKey  string `json:"-"`
	BaseURL string
	Timeout time.Duration
	Client  httpclient.Client `json:"-"`
}

func (Config) String() string     { return "OpenWeather provider configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	key       string
	useEnvKey bool
	transport vendorwire.Transport
}

func (Provider) String() string     { return "OpenWeather provider" }
func (p Provider) GoString() string { return p.String() }

var ErrMissingKey = errors.New("openweather: OPENWEATHER_API_KEY is required")

var _ weather.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	environmentURL := strings.TrimRight(os.Getenv("OPENWEATHER_BASE_URL"), "/")
	if config.BaseURL == "" {
		config.BaseURL = environmentURL
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.openweathermap.org/data/3.0"
	}
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	endpoint, err := url.Parse(config.BaseURL)
	trusted := config.Client == nil && (strings.TrimRight(config.BaseURL, "/") == environmentURL ||
		err == nil && endpoint.Scheme == "https" && strings.EqualFold(endpoint.Hostname(), "api.openweathermap.org") &&
			(endpoint.Port() == "" || endpoint.Port() == "443"))
	return &Provider{key: config.APIKey, useEnvKey: trusted, transport: transport}, nil
}

func (p *Provider) fetch(ctx context.Context, location weather.Location, exclude string) (response, error) {
	key := p.key
	if key == "" && p.useEnvKey {
		key = os.Getenv("OPENWEATHER_API_KEY")
	}
	if key == "" {
		return response{}, missingKey()
	}
	params, err := weatherwire.Coordinates(location, "lat", "lon")
	if err != nil {
		return response{}, err
	}
	params.Set("appid", key)
	params.Set("units", "metric")
	params.Set("exclude", exclude)
	value, _, err := vendorwire.Read[response](ctx, p.transport, "/onecall", params, nil, weather.ErrUpstream, weather.ErrRateLimit)
	return value, err
}

type conditions struct {
	Timestamp *int64 `json:"dt"`
	Humidity  *float64
	Speed     *float64 `json:"wind_speed"`
	Direction *float64 `json:"wind_deg"`
	Gust      *float64 `json:"wind_gust"`
	Weather   []struct{ ID *int }
}

func (c conditions) valid() bool {
	return c.Timestamp != nil && c.Humidity != nil && c.Speed != nil
}

func (c conditions) wind() weather.Wind {
	reading := weather.Wind{SpeedKmh: *c.Speed * 3.6, DirectionDeg: c.Direction}
	if c.Gust != nil {
		gust := *c.Gust * 3.6
		reading.GustKmh = &gust
	}
	return reading
}

func (c conditions) code() int {
	if len(c.Weather) == 0 || c.Weather[0].ID == nil {
		return 0
	}
	return WMOCode(*c.Weather[0].ID)
}

type rain struct {
	Hour float64 `json:"1h"`
}

type point struct {
	conditions
	Temp      *float64
	FeelsLike *float64 `json:"feels_like"`
	Rain      rain
	Snow      rain
}

func (p point) observation() (weather.Observation, error) {
	if !p.conditions.valid() || p.Temp == nil || p.FeelsLike == nil {
		return weather.Observation{}, weather.ErrUpstream
	}
	code := p.code()
	return weather.Observation{Time: time.Unix(*p.Timestamp, 0).UTC(), TemperatureC: *p.Temp, FeelsLikeC: *p.FeelsLike,
		Humidity: *p.Humidity, PrecipitationMm: p.Rain.Hour + p.Snow.Hour, Wind: p.wind(), Code: code, Summary: SummarizeWMOCode(code)}, nil
}

type daily struct {
	conditions
	Temp      struct{ Min, Max *float64 }
	FeelsLike struct{ Morn, Day, Eve, Night *float64 } `json:"feels_like"`
	Rain      float64
	Snow      float64
}

func (d daily) forecast() (weather.Daily, error) {
	feels := d.FeelsLike
	if !d.conditions.valid() || d.Temp.Min == nil || d.Temp.Max == nil || feels.Morn == nil || feels.Day == nil || feels.Eve == nil || feels.Night == nil {
		return weather.Daily{}, weather.ErrUpstream
	}
	code := d.code()
	return weather.Daily{Date: time.Unix(*d.Timestamp, 0).UTC(), TemperatureMinC: *d.Temp.Min, TemperatureMaxC: *d.Temp.Max,
		FeelsLikeMinC: min(*feels.Morn, *feels.Day, *feels.Eve, *feels.Night), FeelsLikeMaxC: max(*feels.Morn, *feels.Day, *feels.Eve, *feels.Night),
		Humidity: *d.Humidity, PrecipitationMm: d.Rain + d.Snow, Wind: d.wind(), Code: code, Summary: SummarizeWMOCode(code)}, nil
}

type response struct {
	Current *point
	Hourly  []*point
	Daily   []*daily
}

func (p *Provider) Current(ctx context.Context, location weather.Location) (weather.Observation, error) {
	data, err := p.fetch(ctx, location, "minutely,hourly,daily")
	if err != nil {
		return weather.Observation{}, err
	}
	if data.Current != nil {
		return data.Current.observation()
	}
	if len(data.Hourly) > 0 && data.Hourly[0] != nil {
		return data.Hourly[0].observation()
	}
	return weather.Observation{}, errors.New("openweather: response did not contain a current weather observation")
}

func (p *Provider) Forecast(ctx context.Context, location weather.Location, count int) ([]weather.Daily, error) {
	if count == 0 {
		count = 7
	}
	data, err := p.fetch(ctx, location, "current,minutely,hourly")
	if err != nil {
		return nil, err
	}
	rows := data.Daily[:max(0, min(count, len(data.Daily)))]
	result := make([]weather.Daily, 0, len(rows))
	for _, row := range rows {
		if row != nil {
			forecast, err := row.forecast()
			if err != nil {
				return nil, err
			}
			result = append(result, forecast)
		}
	}
	return result, nil
}

func (p *Provider) Hourly(ctx context.Context, location weather.Location, count int) ([]weather.Observation, error) {
	if count == 0 {
		count = 24
	}
	data, err := p.fetch(ctx, location, "current,minutely,daily")
	if err != nil {
		return nil, err
	}
	rows := data.Hourly[:max(0, min(count, len(data.Hourly)))]
	result := make([]weather.Observation, 0, len(rows))
	for _, row := range rows {
		if row != nil {
			observation, err := row.observation()
			if err != nil {
				return nil, err
			}
			result = append(result, observation)
		}
	}
	return result, nil
}

// SummarizeWMOCode returns the portable label for a weather code.
func SummarizeWMOCode(code int) string { return weatherwire.Summary(code) }

var codes = map[int]int{
	300: 51, 310: 51, 313: 51, 302: 55, 312: 55, 314: 55,
	500: 61, 502: 65, 503: 65, 504: 65, 511: 66, 520: 80, 521: 81, 522: 82, 531: 82,
	600: 71, 602: 75, 611: 67, 612: 67, 613: 67, 615: 67, 616: 67, 620: 85, 621: 86, 622: 86,
	801: 1, 802: 2, 803: 3, 804: 3,
}

// WMOCode maps an OpenWeather condition to the portable WMO code.
func WMOCode(code int) int {
	if mapped, present := codes[code]; present {
		return mapped
	}
	switch code / 100 {
	case 2:
		return 95
	case 3:
		return 53
	case 5:
		return 63
	case 6:
		return 73
	case 7:
		return 45
	}
	return 0
}
