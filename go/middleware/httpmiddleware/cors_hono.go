package httpmiddleware

import (
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// HonoCORSDefaults translates application environment settings into the portable CORS policy.
func HonoCORSDefaults(env map[string]string) CORSOptions {
	options := CORSOptions{
		Credentials: true, Origins: []string{"capacitor://localhost", "capacitor-electron://-"},
		ExposedHeaders: []string{"authorization", "set-authorization"},
	}
	if env["NODE_ENV"] == "development" || env["NODE_ENV"] == "test" {
		options.OriginPatterns = []*regexp.Regexp{regexp.MustCompile(`^https?://(localhost|127\.0\.0\.1)(:\d+)?$`)}
	}
	for _, name := range []string{"APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL"} {
		for raw := range strings.SplitSeq(env[name], ",") {
			origin := strings.TrimSpace(raw)
			if origin == "" {
				continue
			}
			if parsed, err := url.Parse(origin); err == nil && parsed.Host != "" && (parsed.Scheme == "http" || parsed.Scheme == "https") {
				host := strings.ToLower(parsed.Host)
				if parsed.Scheme == "http" {
					host = strings.TrimSuffix(host, ":80")
				} else {
					host = strings.TrimSuffix(host, ":443")
				}
				origin = parsed.Scheme + "://" + host
			}
			if !slices.Contains(options.Origins, origin) {
				options.Origins = append(options.Origins, origin)
			}
		}
	}
	if scheme := env["APP_URL_SCHEME"]; scheme != "" {
		origin := scheme + "://-"
		if !slices.Contains(options.Origins, origin) {
			options.Origins = append(options.Origins, origin)
		}
	}
	return options
}

// NewHonoCORS emits the same preflight headers as the Hono middleware adapter.
func NewHonoCORS(options CORSOptions) (func(http.Handler) http.Handler, error) {
	if options.Credentials && (options.AllowAnyOrigin || len(options.Origins) == 0 && len(options.OriginPatterns) == 0 && options.AllowOrigin == nil) {
		return nil, errors.New("credentialed CORS requires an explicit origin allowlist")
	}
	if options.MaxAge < 0 {
		return nil, errors.New("cors: maximum preflight age must be nonnegative")
	}
	status := options.OptionsSuccessStatus
	if status == 0 {
		status = http.StatusNoContent
	}
	if status < 200 || status >= 300 {
		return nil, errors.New("cors: preflight success status must be a 2xx code")
	}
	origins := make(map[string]bool, len(options.Origins))
	for _, origin := range options.Origins {
		if _, ok := originValue(origin); !ok {
			return nil, errors.New("cors: each allowed origin needs a scheme and host")
		}
		origins[origin] = true
	}
	patterns := slices.Clone(options.OriginPatterns)
	methods := options.Methods
	if methods == nil {
		methods = []string{"GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"}
	}
	for _, tokens := range [][]string{methods, options.AllowedHeaders, options.ExposedHeaders} {
		if _, err := corsTokens(tokens); err != nil {
			return nil, err
		}
	}
	methodList, headerList, exposeList := strings.Join(methods, ","), strings.Join(options.AllowedHeaders, ","), strings.Join(options.ExposedHeaders, ", ")
	wildcard := options.AllowAnyOrigin || len(origins) == 0 && len(patterns) == 0 && options.AllowOrigin == nil
	allowed := func(r *http.Request, origin string) bool {
		if _, valid := originValue(origin); !valid {
			return false
		}
		if origins[origin] {
			return true
		}
		for _, pattern := range patterns {
			if pattern != nil && pattern.MatchString(origin) {
				return true
			}
		}
		if options.AllowOrigin != nil {
			ok, err := options.AllowOrigin(r, origin)
			return err == nil && ok
		}
		return false
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			header := w.Header()
			origin := r.Header.Get("Origin")
			if wildcard {
				header.Set("Access-Control-Allow-Origin", "*")
			} else {
				addVary(header, "Origin")
				if allowed(r, origin) {
					header.Set("Access-Control-Allow-Origin", origin)
				}
			}
			if options.Credentials {
				header.Set("Access-Control-Allow-Credentials", "true")
			}
			if exposeList != "" {
				header.Set("Access-Control-Expose-Headers", exposeList)
			}
			if r.Method == http.MethodOptions {
				header.Set("Access-Control-Allow-Methods", methodList)
				allowedHeaders := headerList
				if options.AllowedHeaders == nil {
					addVary(header, "Access-Control-Request-Headers")
					requested := r.Header.Values("Access-Control-Request-Headers")
					for _, name := range strings.Split(strings.Join(requested, ","), ",") {
						if strings.TrimSpace(name) == "" {
							continue
						}
						if _, err := corsTokens([]string{strings.TrimSpace(name)}); err != nil {
							requested = nil
							break
						}
					}
					allowedHeaders = strings.Join(requested, ",")
				}
				if allowedHeaders != "" {
					header.Set("Access-Control-Allow-Headers", allowedHeaders)
				}
				if options.MaxAge > 0 {
					header.Set("Access-Control-Max-Age", strconv.Itoa(options.MaxAge))
				}
				if !options.PreflightContinue {
					header.Set("Content-Length", "0")
					w.WriteHeader(status)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}

func addVary(header http.Header, value string) {
	for _, line := range header.Values("Vary") {
		for field := range strings.SplitSeq(line, ",") {
			field = strings.TrimSpace(field)
			if field == "*" || strings.EqualFold(field, value) {
				return
			}
		}
	}
	values := header.Values("Vary")
	if len(values) != 0 {
		value = strings.Join(values, ", ") + ", " + value
	}
	header.Set("Vary", value)
}
