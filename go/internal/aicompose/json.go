package aicompose

import (
	"bytes"
	"encoding/json"
	"regexp"
)

var jsonEscapes = regexp.MustCompile(`\\\\|\\u202[89]`)

// JavaScriptJSON encodes JSON with the same string escaping as JSON.stringify.
func JavaScriptJSON(value any) ([]byte, error) {
	var output bytes.Buffer
	encoder := json.NewEncoder(&output)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	// Match escaped backslashes before Unicode separators, so a literal
	// sequence such as "\u2028" remains distinguishable from the separator.
	return jsonEscapes.ReplaceAllFunc(bytes.TrimSuffix(output.Bytes(), []byte{'\n'}), func(escape []byte) []byte {
		switch string(escape) {
		case `\u2028`:
			return []byte("\u2028")
		case `\u2029`:
			return []byte("\u2029")
		default:
			return escape
		}
	}), nil
}
