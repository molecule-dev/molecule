package database

// SQLFeature is a schema construct that may require a different database bond.
type SQLFeature string

const (
	ForeignKeyAction   SQLFeature = "fk-referential-action"
	PartialIndex       SQLFeature = "partial-index"
	UniquePartialIndex SQLFeature = "unique-partial-index"
)

type SQLSupport string

const (
	SQLNative      SQLSupport = "native"
	SQLTranslated  SQLSupport = "translated"
	SQLUnsupported SQLSupport = "unsupported"
)

type SQLCapability struct {
	Support SQLSupport `json:"support"`
	Note    string     `json:"note,omitempty"`
}

type SQLCapabilities map[SQLFeature]SQLCapability

type SQLRequirement struct {
	Feature   SQLFeature `json:"feature"`
	Detail    string     `json:"detail"`
	Statement string     `json:"statement"`
	Source    string     `json:"source,omitempty"`
}

type SQLIssueKind string

const (
	UnsupportedSQLFeature SQLIssueKind = "unsupported"
	MissingSQLCapability  SQLIssueKind = "missing-capability"
)

type SQLCompatibilityIssue struct {
	SQLRequirement
	Kind    SQLIssueKind `json:"kind"`
	Message string       `json:"message"`
}

type SQLCompatibilityOptions struct {
	Provider string `json:"provider,omitempty"`
	Source   string `json:"source,omitempty"`
}
