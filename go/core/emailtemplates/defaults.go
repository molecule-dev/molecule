// Package emailtemplates defines transactional email templates.
package emailtemplates

import (
	_ "embed"
	"encoding/json"
)

//go:embed defaults.json
var defaults []byte

// Template holds the translation keys and English fallback for a message.
type Template struct {
	Key            string   `json:"key"`
	SubjectKey     string   `json:"subjectKey"`
	DefaultSubject string   `json:"defaultSubject"`
	TextKey        string   `json:"textKey"`
	DefaultText    string   `json:"defaultText"`
	HTMLKey        string   `json:"htmlKey"`
	DefaultHTML    string   `json:"defaultHtml"`
	Variables      []string `json:"variables"`
}

// Defaults returns independent copies of the stable keys and built-in templates.
func Defaults() (map[string]string, map[string]Template, error) {
	var value struct {
		Keys      map[string]string   `json:"keys"`
		Templates map[string]Template `json:"templates"`
	}
	err := json.Unmarshal(defaults, &value)
	return value.Keys, value.Templates, err
}
