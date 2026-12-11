package payments

import (
	"errors"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const DefaultPlanUpdatedPath = "/plan-updated"

// RedirectConfig accepts only a trusted app origin and app-relative routes.
// LocalDevelopment allows the conventional frontend port beside the API.
type RedirectConfig struct {
	AppOrigin        string
	Origin           string
	LocalDevelopment bool
	APIPort          int
	PlanUpdatedPath  string
	CheckoutCancel   string
	BillingReturn    string
}

type Redirects struct {
	origin, updated, cancel, billing string
	fallback                         bool
}

type CheckoutRedirects struct {
	SuccessURL, CancelURL string
	AppOrigin             string
	UsingFallbackOrigin   bool
}

var sessionPlaceholder = regexp.MustCompile(`^\{[A-Z][A-Z0-9_]{0,63}\}$`)
var browserQueryComponent = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

// NewRedirects validates checkout and portal destinations at app startup.
func NewRedirects(cfg RedirectConfig) (Redirects, error) {
	raw := cfg.AppOrigin
	if raw == "" {
		raw = cfg.Origin
	}
	fallback := raw == ""
	if fallback {
		if !cfg.LocalDevelopment {
			return Redirects{}, MissingConfiguration("APP_ORIGIN", "payment redirects")
		}
		port := cfg.APIPort
		if port == 0 {
			port = 4000
		}
		if port <= 1000 || port > 65535 {
			return Redirects{}, ErrProviderConfig
		}
		raw = "http://localhost:" + strconv.Itoa(port-1000)
	}
	origin, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || !acceptableOrigin(origin) {
		return Redirects{}, errors.New("payments: invalid redirect app origin")
	}
	if cfg.PlanUpdatedPath == "" {
		cfg.PlanUpdatedPath = DefaultPlanUpdatedPath
	}
	updated, validUpdated := appPath(cfg.PlanUpdatedPath, true)
	cancel, validCancel := appPath(cfg.CheckoutCancel, true)
	portal, validPortal := appPath(cfg.BillingReturn, true)
	if !validUpdated || !validCancel || !validPortal {
		return Redirects{}, errors.New("payments: invalid app-relative redirect path")
	}
	return Redirects{origin: origin.String(), fallback: fallback, updated: updated, cancel: cancel, billing: portal}, nil
}

func acceptableOrigin(origin *url.URL) bool {
	if origin == nil || origin.Hostname() == "" || origin.User != nil || origin.Path != "" || origin.RawQuery != "" ||
		origin.ForceQuery || origin.Fragment != "" || strings.ContainsAny(origin.Host, "\\\r\n\t") {
		return false
	}
	if origin.Scheme == "https" {
		return true
	}
	ip := net.ParseIP(origin.Hostname())
	return origin.Scheme == "http" && (strings.EqualFold(origin.Hostname(), "localhost") || ip != nil && ip.IsLoopback())
}

func appPath(path string, configured bool) (string, bool) {
	if path == "" {
		return "", true
	}
	if configured && !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	plain, err := url.PathUnescape(path)
	if err != nil || !strings.HasPrefix(path, "/") || strings.HasPrefix(plain, "//") ||
		strings.ContainsAny(plain, "\\\r\n\t\x00#") {
		return "", false
	}
	parsed, err := url.ParseRequestURI(path)
	return path, err == nil && parsed.Host == "" && !parsed.IsAbs()
}

// Checkout builds same-origin return URLs. A provider's literal placeholder
// stays unescaped so it can substitute the checkout identity.
func (r Redirects) Checkout(provider, placeholder string) (CheckoutRedirects, error) {
	if r.origin == "" {
		return CheckoutRedirects{}, MissingConfiguration("APP_ORIGIN", "payment redirects")
	}
	if provider == "" || placeholder != "" && !sessionPlaceholder.MatchString(placeholder) {
		return CheckoutRedirects{}, ErrProviderConfig
	}
	path, raw, _ := strings.Cut(r.updated, "?")
	query, err := url.ParseQuery(raw)
	if err != nil {
		return CheckoutRedirects{}, errors.New("payments: invalid checkout redirect query")
	}
	query.Del("sessionId")
	query.Del("provider")
	values := "provider=" + browserQueryComponent.Replace(url.QueryEscape(provider))
	if placeholder != "" {
		values += "&sessionId=" + placeholder
	}
	if extra := query.Encode(); extra != "" {
		values += "&" + extra
	}
	return CheckoutRedirects{AppOrigin: r.origin, UsingFallbackOrigin: r.fallback,
		SuccessURL: r.origin + path + "?" + values, CancelURL: r.origin + r.cancel}, nil
}

// Origin is the configured application origin.
func (r Redirects) Origin() string { return r.origin }

// BillingPortal allows an optional same-origin path supplied by the app client.
func (r Redirects) BillingPortal(returnPath string) (string, error) {
	if r.origin == "" {
		return "", MissingConfiguration("APP_ORIGIN", "payment redirects")
	}
	if path, valid := appPath(returnPath, false); valid && path != "" {
		return r.origin + path, nil
	}
	return r.origin + r.billing, nil
}

// IsActiveStatus reports whether a provider status can confer an entitlement.
func IsActiveStatus(status SubscriptionStatus) bool { return status == Active || status == Trialing }
