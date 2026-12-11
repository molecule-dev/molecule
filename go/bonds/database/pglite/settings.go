package pglite

import (
	"os"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const (
	DataDirectoryKey    = "PGLITE_DATA_DIR"
	ModulesDirectoryKey = "PGLITE_NODE_DIR"
	SocketURLKey        = "PGLITE_URL"
	DefaultDataDir      = "./data/pglite"
	defaultDataDir      = DefaultDataDir
)

// ChooseDataDir resolves the data directory from config, then PGLITE_DATA_DIR,
// then DefaultDataDir.
func ChooseDataDir(config EmbeddedConfig) string {
	if config.DataDir != "" {
		return config.DataDir
	}
	if value := os.Getenv(DataDirectoryKey); value != "" {
		return value
	}
	return DefaultDataDir
}

// SecretDefinitions describes the optional local engine and socket settings.
func SecretDefinitions() []secrets.Definition {
	optional, dataDir := false, defaultDataDir
	return []secrets.Definition{
		{
			Key:         DataDirectoryKey,
			Description: "PGlite data directory, or memory:// for an independent in-memory database.",
			Required:    &optional,
			Example:     dataDir,
			Default:     &dataDir,
		},
		{
			Key:         ModulesDirectoryKey,
			Description: "Directory containing the local PGlite engine's installed Node packages.",
			Required:    &optional,
		},
		{
			Key:         SocketURLKey,
			Description: "PostgreSQL connection URL for a separately managed, loopback-only PGlite server.",
			Required:    &optional,
		},
	}
}

// SQLCapabilities reports the PostgreSQL features provided by the PGlite engine.
func SQLCapabilities() database.SQLCapabilities {
	return database.SQLCapabilities{
		database.ForeignKeyAction:   {Support: database.SQLNative, Note: "PGlite applies and enforces foreign-key actions natively."},
		database.PartialIndex:       {Support: database.SQLNative, Note: "PGlite applies partial index statements as written."},
		database.UniquePartialIndex: {Support: database.SQLNative, Note: "PGlite enforces uniqueness for records matching the index predicate."},
	}
}

// SQLCapabilities reports the PostgreSQL features provided by the PGlite engine.
func (*Pool) SQLCapabilities() database.SQLCapabilities {
	return SQLCapabilities()
}
