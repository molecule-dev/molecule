// Package defaultbonds constructs isolated, ready-to-use Molecule provider registries.
package defaultbonds

import (
	"errors"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/config/env"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/jwt/hs256"
	"github.com/molecule-dev/molecule/go/bonds/jwt/webcrypto"
	"github.com/molecule-dev/molecule/go/bonds/password/scrypt"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/device"
)

type PortableOptions struct {
	Env       map[string]string  `json:"-"`
	Pool      database.Pool      `json:"-"`
	Store     database.DataStore `json:"-"`
	Email     emails.Transport   `json:"-"`
	RateLimit ratelimit.Provider `json:"-"`
	Clock     func() time.Time   `json:"-"`
}

func (PortableOptions) String() string           { return "portable Molecule bond options" }
func (options PortableOptions) GoString() string { return options.String() }

// NewPortable installs the Go equivalents of the default portable API bonds.
// A pooled database and its store are supplied together. The caller owns both.
func NewPortable(options PortableOptions) (*bond.Registry, error) {
	if (options.Pool == nil) != (options.Store == nil) {
		return nil, errors.New("default bonds: provide the database pool and store together")
	}
	secret := options.Env["JWT_HMAC_SECRET"]
	if secret == "" {
		return nil, errors.New("default bonds: JWT_HMAC_SECRET is required")
	}
	claims, err := webcrypto.New(webcrypto.Config{Secret: secret, Clock: options.Clock})
	if err != nil {
		return nil, err
	}
	sessions, err := hs256.New(secret)
	if err != nil {
		return nil, err
	}
	cookieOptions := httpmiddleware.CookieOptions{}
	if value, exists := options.Env["SESSION_SECRET"]; exists {
		cookieOptions.Secrets = []string{value}
	}
	cookies, err := httpmiddleware.NewHonoCookieParser(cookieOptions)
	if err != nil {
		return nil, err
	}
	cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(options.Env))
	if err != nil {
		return nil, err
	}
	limits := options.RateLimit
	if limits == nil {
		limits, err = memory.New(memory.Config{Clock: options.Clock})
		if err != nil {
			return nil, err
		}
	}
	transport := options.Email
	if transport == nil {
		transport = new(capture.Provider)
	}
	registry := new(bond.Registry)
	if err := errors.Join(
		bond.Register(registry, config.Category, env.NewScoped(options.Env)),
		bond.Register(registry, jwt.Category, sessions),
		bond.Register(registry, jwt.ClaimsCategory, claims),
		bond.Register(registry, password.Category, scrypt.Provider{}),
		bond.Register(registry, ratelimit.Category, limits),
		bond.Register(registry, emails.Category, transport),
		bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
		bond.Register(registry, httpmiddleware.JSONParserCategory, portableJSON),
		bond.Register(registry, httpmiddleware.CookieParserCategory, cookies),
		bond.Register(registry, httpmiddleware.CookieFactoryCategory, httpmiddleware.NewHonoCookieParser),
		bond.Register(registry, httpmiddleware.CORSCategory, cors),
		bond.Register(registry, httpmiddleware.CORSFactoryCategory, httpmiddleware.NewHonoCORS),
	); err != nil {
		return nil, err
	}
	if options.Pool != nil {
		if err := registerDatabase(registry, options.Pool, options.Store); err != nil {
			return nil, err
		}
		if err := bond.Register(registry, device.Category, device.New(options.Pool, options.Clock, analytics.NewBondProxy(registry))); err != nil {
			return nil, err
		}
	}
	return registry, nil
}

func portableJSON(options httpmiddleware.JSONBodyOptions) (defaulthttp.Middleware, error) {
	converted := httpmiddleware.HonoJSONBodyOptions{Types: options.Types, Strict: options.Strict}
	if options.MaxBytes != 0 {
		converted.Limit = strconv.FormatInt(options.MaxBytes, 10)
	}
	return httpmiddleware.NewHonoJSONBodyParser(converted)
}
