// Package weatherwire validates coordinates and describes WMO conditions.
package weatherwire

import (
	"math"
	"net/url"
	"strconv"

	"github.com/molecule-dev/molecule/go/core/weather"
)

// Coordinates builds metric weather request coordinates with geographic bounds.
func Coordinates(location weather.Location, lat, lon string) (url.Values, error) {
	if math.IsNaN(location.Lat) || math.IsNaN(location.Lon) || math.Abs(location.Lat) > 90 || math.Abs(location.Lon) > 180 {
		return nil, weather.ErrLocation
	}
	return url.Values{
		lat: {strconv.FormatFloat(location.Lat, 'f', -1, 64)}, lon: {strconv.FormatFloat(location.Lon, 'f', -1, 64)},
	}, nil
}

var summaries = map[int]string{
	0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Fog",
	51: "Light drizzle", 53: "Moderate drizzle", 55: "Dense drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
	61: "Light rain", 63: "Moderate rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
	71: "Light snow", 73: "Moderate snow", 75: "Heavy snow", 77: "Snow grains", 80: "Light rain showers",
	81: "Moderate rain showers", 82: "Violent rain showers", 85: "Light snow showers", 86: "Heavy snow showers",
	95: "Thunderstorm", 96: "Thunderstorm with hail", 99: "Thunderstorm with hail",
}

// Summary gives the locale-independent label for a reported WMO code.
func Summary(code int) string {
	if summary, ok := summaries[code]; ok {
		return summary
	}
	return "Unknown"
}
