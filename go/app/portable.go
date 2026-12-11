package app

import (
	"context"
	"errors"
	"net/mail"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/user"
)

// MountPortableAccountRoutes mounts user and device routes using portable
// provider bindings. The returned application owns the pool on success.
func MountPortableAccountRoutes(ctx context.Context, router chi.Router, registry *bond.Registry, options Config) (*Application, error) {
	if router == nil {
		return nil, errors.New("default bonds: account routes require a router")
	}
	if options.Database != nil || options.DataStore != nil || options.Tokens != nil || options.JWTSecret != "" ||
		options.Passwords != nil || options.Emails != nil || options.RateLimiter != nil {
		return nil, errors.New("default bonds: configure portable database, authentication, email and rate limits in the registry")
	}
	var poolError, storeError, tokenError, passwordError, emailError, limitError error
	options.Database, poolError = bond.Require[database.Pool](registry, database.Category)
	options.DataStore, storeError = bond.Require[database.DataStore](registry, database.StoreCategory)
	options.Tokens, tokenError = bond.Require[jwt.Provider](registry, jwt.Category)
	options.Passwords, passwordError = bond.Require[password.Provider](registry, password.Category)
	options.Emails, emailError = bond.Require[emails.Transport](registry, emails.Category)
	options.RateLimiter, limitError = bond.Require[ratelimit.Provider](registry, ratelimit.Category)
	settings, configError := bond.Require[config.Provider](registry, config.Category)
	if err := errors.Join(poolError, storeError, tokenError, passwordError, emailError, limitError, configError); err != nil {
		return nil, err
	}
	if options.Resources == nil {
		options.Resources = []Resource{ResourceUser, ResourceDevice}
	} else if !slices.Contains(options.Resources, ResourceUser) || !slices.Contains(options.Resources, ResourceDevice) {
		return nil, errors.New("default bonds: portable account routes require user and device resources")
	}
	if options.AuthScheme == "" {
		options.AuthScheme, _ = user.NormalizeAuthScheme(config.Get(settings, "AUTH_SCHEME", user.DefaultAuthScheme))
	}
	if options.SessionRefreshAfter == 0 {
		age, err := time.ParseDuration(strings.TrimSpace(config.Get(settings, "JWT_REFRESH_TIME", "")) + "ms")
		if err == nil && age > 0 {
			options.SessionRefreshAfter = age
		}
	}
	options.PartitionedCookies = options.PartitionedCookies || config.Get(settings, "MOL_CROSS_SITE_COOKIES", "") == "1"
	options.SecureCookies = options.SecureCookies || options.PartitionedCookies || config.Get(settings, "NODE_ENV", "") == "production"
	options.AllowedOrigins = slices.Clone(options.AllowedOrigins)
	configured := httpmiddleware.HonoCORSDefaults(map[string]string{
		"APP_ORIGIN":  config.Get(settings, "APP_ORIGIN", ""),
		"SITE_ORIGIN": config.Get(settings, "SITE_ORIGIN", ""),
	})
	for _, origin := range configured.Origins {
		if strings.HasPrefix(origin, "http://") || strings.HasPrefix(origin, "https://") {
			options.AllowedOrigins = append(options.AllowedOrigins, origin)
		}
	}
	if options.AppName == "" {
		options.AppName = strings.TrimSpace(config.Get(settings, "APP_NAME", ""))
	}
	if options.EmailFrom.Address == "" {
		if configuredFrom := strings.TrimSpace(config.Get(settings, "EMAIL_FROM", "")); configuredFrom != "" {
			if parsed, err := mail.ParseAddress(configuredFrom); err == nil {
				options.EmailFrom = *parsed
			}
		}
	}
	if _, local := options.Emails.(*capture.Provider); local && options.EmailFrom.Address == "" {
		options.EmailFrom = mail.Address{Address: "no-reply@molecule.invalid"}
	}
	siteOrigin := strings.TrimSpace(config.Get(settings, "SITE_ORIGIN", ""))
	if siteOrigin == "" {
		siteOrigin = strings.TrimSpace(config.Get(settings, "APP_ORIGIN", ""))
	}
	if siteOrigin != "" {
		if parsed, err := url.Parse(siteOrigin); err == nil && parsed.User == nil && parsed.Hostname() != "" &&
			parsed.RawQuery == "" && parsed.Fragment == "" && (parsed.Scheme == "https" || parsed.Scheme == "http") &&
			(parsed.Path == "" || parsed.Path == "/") {
			if options.PasswordResetOrigin == "" {
				options.PasswordResetOrigin = siteOrigin
			}
			if options.OAuthOrigin == "" {
				if _, err := configuredOrigin(siteOrigin); err == nil {
					options.OAuthOrigin = siteOrigin
				}
			}
		}
	}
	if options.PaymentNotificationSecret == "" {
		options.PaymentNotificationSecret = strings.TrimSpace(config.Get(settings, "PAYMENT_NOTIFICATION_SECRET", ""))
	}
	application, err := New(ctx, options)
	if err != nil {
		return nil, err
	}
	application.accountRoutes(router)
	return application, nil
}
