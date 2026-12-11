package pglite

// Extension names a packaged module supported by the local PGlite engine.
type Extension string

const (
	ExtensionAGE        Extension = "age"
	ExtensionHashIDs    Extension = "pg_hashids"
	ExtensionIVM        Extension = "pg_ivm"
	ExtensionTextSearch Extension = "pg_textsearch"
	ExtensionUUIDv7     Extension = "pg_uuidv7"
	ExtensionPgTAP      Extension = "pgtap"
)

func (e Extension) valid() bool {
	switch e {
	case ExtensionAGE, ExtensionHashIDs, ExtensionIVM, ExtensionTextSearch, ExtensionUUIDv7, ExtensionPgTAP:
		return true
	default:
		return false
	}
}
