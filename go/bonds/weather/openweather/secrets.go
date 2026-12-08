package openweather

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the One Call provider's credential.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "OPENWEATHER_API_KEY", Required: &required,
		Description: "OpenWeather API key — Sign up at OpenWeatherMap (free tier available) and copy your API key.",
		HelpURL:     "https://home.openweathermap.org/api_keys"}}
}
