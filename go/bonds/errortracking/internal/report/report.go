package report

import (
	"bytes"
	"encoding/json"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"

	"github.com/molecule-dev/molecule/go/core/errortracking"
)

// Defaults holds an optional application-supplied user. Per-event users take precedence.
type Defaults struct {
	user atomic.Pointer[errortracking.User]
}

func (d *Defaults) SetUser(user *errortracking.User) {
	if user != nil {
		copy := *user
		user = &copy
	}
	d.user.Store(user)
}

func (d *Defaults) Context(value errortracking.Context) errortracking.Context {
	if value.User == nil {
		value.User = d.user.Load()
	}
	if value.User != nil {
		copy := *value.User
		value.User = &copy
	}
	value.Tags, value.Extra = filterMap(value.Tags, 0), filterMap(value.Extra, 0)
	if source := value.Request; source != nil {
		request := &errortracking.Request{Method: source.Method, URL: cleanURL(source.URL), Query: filterMap(source.Query, 0)}
		if len(source.Headers) != 0 {
			request.Headers = make(map[string][]string, len(source.Headers))
			for key, values := range source.Headers {
				if !sensitive(key) {
					request.Headers[key] = slices.Clone(values)
				}
			}
		}
		value.Request = request
	}
	return value
}

var compact = strings.NewReplacer("-", "", "_", "", " ", "", ".", "")

func sensitive(key string) bool {
	key = compact.Replace(strings.ToLower(key))
	switch key {
	case "authorization", "proxyauthorization", "cookie", "setcookie", "apikey", "xapikey", "password", "passwd", "passphrase", "pwd", "token",
		"accesstoken", "refreshtoken", "idtoken", "csrftoken", "xcsrftoken", "secret", "clientsecret", "credential", "credentials", "signature", "dsn",
		"jwt", "apisecret", "privatekey", "secretaccesskey", "awssecretaccesskey", "awsaccesskeyid", "sessiontoken", "awssecuritytoken", "awssessiontoken",
		"xamzcredential", "xamzsecuritytoken", "xamzsignature":
		return true
	default:
		return false
	}
}

func filterMap(values map[string]any, depth int) map[string]any {
	if len(values) == 0 || depth > 20 {
		return nil
	}
	result := make(map[string]any, len(values))
	for key, value := range values {
		if sensitive(key) {
			continue
		}
		result[key] = filterValue(value, depth+1)
	}
	return result
}

func filterValue(value any, depth int) any {
	if depth > 20 {
		return nil
	}
	switch value := value.(type) {
	case map[string]any:
		return filterMap(value, depth)
	case map[string]string:
		filtered := make(map[string]string, len(value))
		for key, item := range value {
			if !sensitive(key) {
				filtered[key] = item
			}
		}
		return filtered
	case []any:
		filtered := make([]any, len(value))
		for i, item := range value {
			filtered[i] = filterValue(item, depth+1)
		}
		return filtered
	default:
		if _, marshaler := value.(json.Marshaler); !marshaler {
			switch reflect.ValueOf(value).Kind() {
			case reflect.Array, reflect.Map, reflect.Pointer, reflect.Slice, reflect.Struct:
			default:
				return value
			}
		}
		// Normalize typed containers to their emitted JSON shape before redaction.
		// This also covers structs with JSON field aliases and json.RawMessage.
		serialized, err := json.Marshal(value)
		if err != nil {
			return nil
		}
		var decoded any
		decoder := json.NewDecoder(bytes.NewReader(serialized))
		decoder.UseNumber()
		if err := decoder.Decode(&decoded); err != nil {
			return nil
		}
		return filterValue(decoded, depth)
	}
}

func cleanURL(value string) string {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Opaque != "" {
		return ""
	}
	parsed.User, parsed.Fragment, parsed.RawFragment = nil, "", ""
	query := parsed.Query()
	for key := range query {
		if sensitive(key) {
			query.Del(key)
		}
	}
	parsed.RawQuery = query.Encode()
	return parsed.String()
}
