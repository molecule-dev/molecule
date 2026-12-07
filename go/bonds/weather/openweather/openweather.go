// Package openweather implements OpenWeather One Call metric forecasts.
package openweather

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/weather"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	"github.com/molecule-dev/molecule/go/internal/weatherwire"
)

type Config struct {
	APIKey, BaseURL string
	Timeout         time.Duration
	Client          httpclient.Client
}

type Provider struct {
	key       string
	transport vendorwire.Transport
}

var _ weather.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("OPENWEATHER_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.openweathermap.org/data/3.0"
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{key: config.APIKey, transport: transport}, nil
}

func (p *Provider) fetch(ctx context.Context, location weather.Location, exclude string) (response, error) {
	key := p.key
	if key == "" {
		key = os.Getenv("OPENWEATHER_API_KEY")
	}
	if key == "" {
		return response{}, errors.New("openweather: OPENWEATHER_API_KEY is required")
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
	Timestamp int64 `json:"dt"`
	Humidity  float64
	Speed     float64  `json:"wind_speed"`
	Direction *float64 `json:"wind_deg"`
	Gust      *float64 `json:"wind_gust"`
	Weather   []struct{ ID int }
}

func (c conditions) wind() weather.Wind {
	reading := weather.Wind{SpeedKmh: c.Speed * 3.6, DirectionDeg: c.Direction}
	if c.Gust != nil {
		gust := *c.Gust * 3.6
		reading.GustKmh = &gust
	}
	return reading
}

func (c conditions) code() int {
	if len(c.Weather) == 0 {
		return 0
	}
	return WMOCode(c.Weather[0].ID)
}

type rain struct {
	Hour float64 `json:"1h"`
}

type point struct {
	conditions
	Temp      float64
	FeelsLike float64 `json:"feels_like"`
	Rain      rain
	Snow      rain
}

func (p point) observation() weather.Observation {
	code := p.code()
	return weather.Observation{Time: time.Unix(p.Timestamp, 0).UTC(), TemperatureC: p.Temp, FeelsLikeC: p.FeelsLike,
		Humidity: p.Humidity, PrecipitationMm: p.Rain.Hour + p.Snow.Hour, Wind: p.wind(), Code: code, Summary: weatherwire.Summary(code)}
}

type daily struct {
	conditions
	Temp      struct{ Min, Max float64 }
	FeelsLike struct{ Morn, Day, Eve, Night float64 } `json:"feels_like"`
	Rain      float64
	Snow      float64
}

func (d daily) forecast() weather.Daily {
	code := d.code()
	feels := d.FeelsLike
	return weather.Daily{Date: time.Unix(d.Timestamp, 0).UTC(), TemperatureMinC: d.Temp.Min, TemperatureMaxC: d.Temp.Max,
		FeelsLikeMinC: min(feels.Morn, feels.Day, feels.Eve, feels.Night), FeelsLikeMaxC: max(feels.Morn, feels.Day, feels.Eve, feels.Night),
		Humidity: d.Humidity, PrecipitationMm: d.Rain + d.Snow, Wind: d.wind(), Code: code, Summary: weatherwire.Summary(code)}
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
		return data.Current.observation(), nil
	}
	if len(data.Hourly) > 0 && data.Hourly[0] != nil {
		return data.Hourly[0].observation(), nil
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
			result = append(result, row.forecast())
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
			result = append(result, row.observation())
		}
	}
	return result, nil
}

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
