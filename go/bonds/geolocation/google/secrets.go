package google

import (
	"errors"

	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const mapsKey = "GOOGLE_MAPS_API_KEY"

// SecretDefinitions lists the API key used for geocoding, places and time zones.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: mapsKey, Required: &required,
		Description: "Google Maps API key — Enable the Geocoding API, Places API, and Time Zone API in Google Cloud Console and create an API key restricted to those three APIs.",
		HelpURL:     "https://console.cloud.google.com/google/maps-apis/credentials", Example: "AIza...",
	}}
}

func missingKey() error {
	service := secrets.New(nil)
	_ = service.Register(SecretDefinitions()...)
	return errors.Join(geolocation.ErrMissingKey, service.NotConfigured(mapsKey, "geolocation"))
}
