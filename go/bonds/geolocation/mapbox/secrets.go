package mapbox

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions lists the scoped token needed by Mapbox geolocation.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "MAPBOX_ACCESS_TOKEN", Required: &required,
		Description: "Mapbox access token — Copy the default public token (or create a scoped one) from your Mapbox account.",
		HelpURL:     "https://account.mapbox.com/access-tokens/", Example: "pk.ey..."}}
}
