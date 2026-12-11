package coinmarketcap

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the credential required by this provider.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "COINMARKETCAP_API_KEY", Required: &required,
		Description: "CoinMarketCap API key — Sign up for the CoinMarketCap API (free tier available) and copy your key.",
		HelpURL:     "https://pro.coinmarketcap.com/account"}}
}
