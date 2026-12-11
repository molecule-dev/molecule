package httpmiddleware

import (
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/net/http/httpguts"
)

const CORSCategory = "middleware:cors"
const CORSFactoryCategory = "middleware:cors:factory"

type CORSOptions struct {
	Origins               []string
	OriginPatterns        []*regexp.Regexp
	AllowOrigin           func(*http.Request, string) (bool, error)
	AllowAnyOrigin        bool
	FixedOrigin           string
	Disabled              bool
	Credentials           bool
	Methods               []string
	AllowedHeaders        []string
	ExposedHeaders        []string
	ExposedHeaderValue    string
	MaxAge                int
	DisablePreflightCache bool
	PreflightContinue     bool
	OptionsSuccessStatus  int
}

// NewExpressCORS uses the Node cors wire policy shared by Express and Hono.
func NewExpressCORS(options CORSOptions) (func(http.Handler) http.Handler, error) {
	return newNodeCORS(options)
}

func originValue(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Hostname() == "" || u.User != nil || u.Path != "" || raw != u.Scheme+"://"+u.Host {
		return nil, false
	}
	return u, true
}

func corsTokens(input []string) (map[string]bool, error) {
	result := make(map[string]bool, len(input))
	for _, name := range input {
		if !httpguts.ValidHeaderFieldName(name) {
			return nil, errors.New("cors: invalid method or header name")
		}
		result[strings.ToLower(name)] = true
	}
	return result, nil
}

func NewCORS(options CORSOptions) (func(http.Handler) http.Handler, error) {
	if options.Disabled {
		return func(next http.Handler) http.Handler { return next }, nil
	}
	if options.FixedOrigin != "" {
		if options.AllowAnyOrigin || options.Origins != nil || options.OriginPatterns != nil || options.AllowOrigin != nil {
			return nil, errors.New("cors: fixed origin cannot be combined with other origin policies")
		}
		options.Origins = []string{options.FixedOrigin}
	}
	if options.AllowAnyOrigin && options.Credentials {
		return nil, errors.New("cors: credentialed requests require an explicit origin policy")
	}
	if options.MaxAge < 0 || options.DisablePreflightCache && options.MaxAge > 0 {
		return nil, errors.New("cors: invalid preflight cache age")
	}
	status := options.OptionsSuccessStatus
	if status == 0 {
		status = 204
	}
	if status < 200 || status >= 300 {
		return nil, errors.New("cors: preflight success status must be a 2xx code")
	}
	origins := make(map[string]bool, len(options.Origins))
	for _, raw := range options.Origins {
		origin := strings.TrimSpace(raw)
		if _, ok := originValue(origin); !ok {
			return nil, errors.New("cors: each allowed origin needs a scheme and host")
		}
		origins[origin] = true
	}
	patterns := slices.Clone(options.OriginPatterns)
	methods, headers, exposed := options.Methods, options.AllowedHeaders, options.ExposedHeaders
	if methods == nil {
		methods = []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}
	}
	if headers == nil {
		headers = []string{"Authorization", "Content-Type"}
	}
	if exposed == nil && options.ExposedHeaderValue == "" {
		exposed = []string{"Authorization"}
	}
	acceptedMethods, err := corsTokens(methods)
	if err != nil {
		return nil, err
	}
	acceptedHeaders, err := corsTokens(headers)
	if err != nil {
		return nil, err
	}
	exposedList, err := exposedHeaderValue(exposed, options.ExposedHeaderValue, ", ")
	if err != nil {
		return nil, err
	}
	methodList, headerList := strings.Join(methods, ", "), strings.Join(headers, ", ")
	policy := OriginPolicy{}
	allowed := func(r *http.Request, origin string) bool {
		if _, ok := originValue(origin); !ok {
			return false
		}
		if options.AllowAnyOrigin || origins[origin] || policy.Allows(r, origin) {
			return true
		}
		for _, pattern := range patterns {
			if pattern != nil && pattern.MatchString(origin) {
				return true
			}
		}
		if options.AllowOrigin != nil {
			value, err := options.AllowOrigin(r, origin)
			return err == nil && value
		}
		return false
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Add("Vary", "Origin")
			origin := r.Header.Get("Origin")
			requestedMethod := r.Header.Get("Access-Control-Request-Method")
			preflight := r.Method == http.MethodOptions && requestedMethod != ""
			if !allowed(r, origin) {
				if preflight {
					WriteError(w, 403, "middleware.cors.originNotAllowed", "Origin is not allowed.")
					return
				}
				next.ServeHTTP(w, r)
				return
			}
			if preflight {
				w.Header().Add("Vary", "Access-Control-Request-Method")
				w.Header().Add("Vary", "Access-Control-Request-Headers")
				if !acceptedMethods[strings.ToLower(requestedMethod)] || !corsHeaderAllowed(acceptedHeaders, r.Header.Values("Access-Control-Request-Headers")) {
					WriteError(w, 403, "middleware.cors.requestNotAllowed", "Requested method or headers are not allowed.")
					return
				}
			}
			if options.AllowAnyOrigin {
				origin = "*"
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			if options.Credentials {
				w.Header().Set("Access-Control-Allow-Credentials", "true")
			}
			if exposedList != "" {
				w.Header().Set("Access-Control-Expose-Headers", exposedList)
			}
			if preflight {
				w.Header().Set("Access-Control-Allow-Methods", methodList)
				if headerList != "" {
					w.Header().Set("Access-Control-Allow-Headers", headerList)
				}
				if options.MaxAge > 0 || options.DisablePreflightCache {
					w.Header().Set("Access-Control-Max-Age", strconv.Itoa(options.MaxAge))
				}
				if !options.PreflightContinue {
					w.WriteHeader(status)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}

func exposedHeaderValue(names []string, value, separator string) (string, error) {
	if names == nil && value != "" {
		var tokens []string
		for token := range strings.SplitSeq(value, ",") {
			tokens = append(tokens, strings.Trim(token, " \t"))
		}
		if _, err := corsTokens(tokens); err != nil {
			return "", err
		}
		return value, nil
	}
	if _, err := corsTokens(names); err != nil {
		return "", err
	}
	return strings.Join(names, separator), nil
}

func corsHeaderAllowed(accepted map[string]bool, header []string) bool {
	for _, line := range header {
		for raw := range strings.SplitSeq(line, ",") {
			name := strings.ToLower(strings.TrimSpace(raw))
			if name != "" && !accepted[name] {
				return false
			}
		}
	}
	return true
}
