package httpmiddleware

import (
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/net/idna"
)

// HonoCORSDefaults translates application environment settings into the portable CORS policy.
func HonoCORSDefaults(env map[string]string) CORSOptions {
	options := CORSOptions{
		Credentials: true, Origins: []string{"capacitor://localhost", "capacitor-electron://-"},
		ExposedHeaderValue: "authorization, set-authorization",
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
			origin = normalizeHonoOrigin(origin)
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

func normalizeHonoOrigin(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || parsed.Scheme != "http" && parsed.Scheme != "https" {
		return raw
	}
	host := parsed.Hostname()
	if address, err := netip.ParseAddr(host); err == nil {
		host = address.String()
	} else {
		host, err = idna.Lookup.ToASCII(host)
		if err != nil {
			return raw
		}
	}
	port := parsed.Port()
	if port != "" {
		canonical, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return raw
		}
		if canonical == 80 && parsed.Scheme == "http" || canonical == 443 && parsed.Scheme == "https" {
			port = ""
		} else {
			port = strconv.FormatUint(canonical, 10)
		}
	}
	if port != "" {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return parsed.Scheme + "://" + host
}

// NewHonoCORS emits the same preflight headers as the Hono middleware adapter.
func NewHonoCORS(options CORSOptions) (func(http.Handler) http.Handler, error) {
	return newNodeCORS(options)
}

func newNodeCORS(options CORSOptions) (func(http.Handler) http.Handler, error) {
	if options.Disabled {
		return func(next http.Handler) http.Handler { return next }, nil
	}
	if options.FixedOrigin != "" {
		if options.AllowAnyOrigin || options.Origins != nil || options.OriginPatterns != nil || options.AllowOrigin != nil {
			return nil, errors.New("cors: fixed origin cannot be combined with other origin policies")
		}
		if _, valid := originValue(options.FixedOrigin); !valid && options.FixedOrigin != "null" {
			return nil, errors.New("cors: fixed origin needs a scheme and host")
		}
	}
	defaultWildcard := options.FixedOrigin == "" && options.Origins == nil && options.OriginPatterns == nil && options.AllowOrigin == nil
	wildcard := options.AllowAnyOrigin || defaultWildcard
	if options.Credentials && wildcard {
		return nil, errors.New("credentialed CORS requires an explicit origin allowlist")
	}
	if options.MaxAge < 0 || options.DisablePreflightCache && options.MaxAge > 0 {
		return nil, errors.New("cors: invalid preflight cache age")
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
		if _, ok := originValue(origin); !ok && origin != "null" {
			return nil, errors.New("cors: each allowed origin needs a scheme and host")
		}
		origins[origin] = true
	}
	patterns := slices.Clone(options.OriginPatterns)
	methods := options.Methods
	if methods == nil {
		methods = []string{"GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"}
	}
	for _, tokens := range [][]string{methods, options.AllowedHeaders} {
		if _, err := corsTokens(tokens); err != nil {
			return nil, err
		}
	}
	methodList, headerList := strings.Join(methods, ","), strings.Join(options.AllowedHeaders, ",")
	exposeList, err := exposedHeaderValue(options.ExposedHeaders, options.ExposedHeaderValue, ",")
	if err != nil {
		return nil, err
	}
	allowed := func(origin string) bool {
		if origin == "null" {
			return origins[origin]
		}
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
		return false
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			header := w.Header()
			origin := r.Header.Get("Origin")
			dynamic := false
			if options.AllowOrigin != nil {
				var err error
				dynamic, err = options.AllowOrigin(r, origin)
				if err != nil {
					writeMiddlewareInternalError(w, r)
					return
				}
				if !dynamic && options.Origins == nil && options.OriginPatterns == nil && !wildcard {
					next.ServeHTTP(w, r)
					return
				}
				if _, valid := originValue(origin); !valid {
					dynamic = false
				}
			}
			if wildcard {
				header.Set("Access-Control-Allow-Origin", "*")
			} else {
				addVary(header, "Origin")
				if options.FixedOrigin != "" {
					header.Set("Access-Control-Allow-Origin", options.FixedOrigin)
				} else if dynamic || allowed(origin) {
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
				if methodList != "" {
					header.Set("Access-Control-Allow-Methods", methodList)
				}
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
				if options.MaxAge > 0 || options.DisablePreflightCache {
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
