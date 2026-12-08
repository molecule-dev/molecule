// Package mockserver serves isolated HTTP fixtures for browser and API tests.
package mockserver

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
)

type Fixture struct {
	Method  string `json:"method"`
	Path    string `json:"path"`
	Success any    `json:"successResponse"`
	Empty   any    `json:"emptyResponse"`
	Error   string `json:"errorResponse"`
}

type route struct {
	key, method             string
	pattern                 *regexp.Regexp
	parameters              int
	success, empty, failure []byte
}

var paramName = regexp.MustCompile(`^[A-Za-z_$][A-Za-z0-9_$]*`)

func apiPath(path string) string {
	if path == "/api" || strings.HasPrefix(path, "/api/") {
		return path
	}
	return "/api" + path
}

func keyFor(method, path string) string { return strings.ToUpper(method) + " " + apiPath(path) }

func compilePath(path string) (*regexp.Regexp, int, error) {
	if !strings.HasPrefix(path, "/") || strings.ContainsAny(path, "\r\n?#\x00") {
		return nil, 0, errors.New("mock server: fixture paths must be absolute paths without query strings")
	}
	var pattern strings.Builder
	pattern.WriteString("(?i)^")
	count := 0
	path = strings.TrimRight(apiPath(path), "/")
	for segment := range strings.SplitSeq(path, "/") {
		if strings.HasPrefix(segment, ":") {
			count++
		}
	}
	for i := 0; i < len(path); i++ {
		switch path[i] {
		case ':', '*':
			name := paramName.FindString(path[i+1:])
			if name != "" {
				if path[i] == ':' {
					pattern.WriteString("([^/]+?)")
				} else {
					pattern.WriteString("(.+?)")
				}
				i += len(name)
				continue
			}
			pattern.WriteString(regexp.QuoteMeta(path[i : i+1]))
		case '{':
			pattern.WriteString("(?:")
		case '}':
			pattern.WriteString(")?")
		default:
			pattern.WriteString(regexp.QuoteMeta(path[i : i+1]))
		}
	}
	pattern.WriteString("/?$")
	matcher, err := regexp.Compile(pattern.String())
	return matcher, count, err
}

func fixtures(values []Fixture) ([]route, error) {
	result := make([]route, 0, len(values))
	keys := make(map[string]bool, len(values))
	for _, item := range values {
		method := strings.ToUpper(item.Method)
		switch method {
		case "GET", "POST", "PUT", "PATCH", "DELETE":
		default:
			return nil, errors.New("mock server: unsupported fixture method")
		}
		pattern, count, err := compilePath(item.Path)
		if err != nil {
			return nil, err
		}
		key := keyFor(method, item.Path)
		if keys[key] {
			return nil, errors.New("mock server: duplicate fixture route")
		}
		keys[key] = true
		defaultError := item.Error
		if defaultError == "" {
			defaultError = "Internal server error"
		}
		failure, _ := json.Marshal(map[string]string{"error": defaultError})
		success, err := json.Marshal(item.Success)
		if err != nil {
			return nil, err
		}
		empty, err := json.Marshal(item.Empty)
		if err != nil {
			return nil, err
		}
		result = append(result, route{key, method, pattern, count, success, empty, failure})
	}
	slices.SortStableFunc(result, func(a, b route) int { return a.parameters - b.parameters })
	return result, nil
}
