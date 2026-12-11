package meilisearch

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the optionally managed Meilisearch binding.
func SecretDefinitions() []secrets.Definition {
	optional, fallback := false, "http://localhost:7700"
	return []secrets.Definition{
		{Key: "MEILISEARCH_URL", Required: &optional, Default: &fallback, Example: fallback,
			Description: "Meilisearch URL — Origin of your Meilisearch instance. molecule.dev runs Meilisearch inside your app's container automatically (dev and production) — set this only to use an external/managed instance; locally, run the official meilisearch Docker container or binary. Provisioned automatically in molecule.dev sandboxes."},
		{Key: "MEILISEARCH_API_KEY", Required: &optional,
			Description: "Meilisearch API key — The master key (or a scoped API key) you configured when launching Meilisearch (--master-key / MEILI_MASTER_KEY). Optional for keyless local or in-container instances. Provisioned automatically in molecule.dev sandboxes."},
	}
}
