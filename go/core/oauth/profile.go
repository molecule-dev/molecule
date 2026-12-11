package oauth

import (
	"bytes"
	"encoding/json"
	"strings"
)

// ProfileData holds optional private provider attributes. OAuth tokens and
// client credentials are excluded from the stored profile.
type ProfileData struct{ encoded string }

func NewProfileData(raw json.RawMessage) ProfileData {
	if len(raw) == 0 || len(raw) > 512<<10 || !json.Valid(raw) {
		return ProfileData{}
	}
	var data map[string]any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&data); err != nil || data == nil {
		return ProfileData{}
	}
	removeCredentials(data)
	clean, err := json.Marshal(data)
	if err != nil {
		return ProfileData{}
	}
	return ProfileData{encoded: string(clean)}
}

// JSON returns the private profile object or an empty string when absent.
func (p ProfileData) JSON() string { return p.encoded }

func (ProfileData) String() string     { return "OAuth profile data" }
func (p ProfileData) GoString() string { return p.String() }

func removeCredentials(value any) {
	switch value := value.(type) {
	case map[string]any:
		for key, field := range value {
			normalized := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(key, "_", ""), "-", ""))
			switch normalized {
			case "accesstoken", "refreshtoken", "idtoken", "clientsecret", "authorization", "password":
				delete(value, key)
			default:
				removeCredentials(field)
			}
		}
	case []any:
		for _, field := range value {
			removeCredentials(field)
		}
	}
}
