package defaultbonds

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"strings"
	"time"

	configenv "github.com/molecule-dev/molecule/go/bonds/config/env"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/jwt/hs256"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/bonds/twofactor/totp"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/device"
)

type StandardOptions struct {
	Env            map[string]string  `json:"-"`
	SecretValues   map[string]string  `json:"-"`
	Database       database.Pool      `json:"-"`
	Store          database.DataStore `json:"-"`
	Origins        []string
	AllowLocalMail bool
	EnableMailgun  bool
	Email          emails.Transport   `json:"-"`
	RateLimit      ratelimit.Provider `json:"-"`
	Clock          func() time.Time   `json:"-"`
}

func (StandardOptions) String() string           { return "standard Molecule bond options" }
func (options StandardOptions) GoString() string { return options.String() }

// NewStandard wires the Go equivalents of the default Express providers into
// an application-owned registry. Local email capture requires an explicit opt-in.
func NewStandard(options StandardOptions) (*bond.Registry, error) {
	if options.Store == nil && options.Database != nil {
		if stores, ok := options.Database.(database.Stores); ok {
			options.Store = stores.DataStore()
		}
	}
	if (options.Database == nil) != (options.Store == nil) {
		return nil, errors.New("default bonds: provide the database pool and its store together")
	}
	credentials := maps.Clone(options.SecretValues)
	signingKey := credentials["JWT_SECRET"]
	if signingKey == "" {
		signingKey = options.Env["JWT_SECRET"]
	}
	tokens, err := hs256.New(signingKey)
	if err != nil {
		return nil, err
	}
	cookieOptions := httpmiddleware.CookieOptions{}
	if value := credentials["SESSION_SECRET"]; value != "" {
		cookieOptions.Secrets = []string{value}
	} else if value := options.Env["SESSION_SECRET"]; value != "" {
		cookieOptions.Secrets = []string{value}
	}
	cookies, err := httpmiddleware.NewCookieParser(cookieOptions)
	if err != nil {
		return nil, err
	}
	corsOptions := httpmiddleware.HonoCORSDefaults(options.Env)
	if options.Origins != nil {
		corsOptions.Origins = options.Origins
		corsOptions.OriginPatterns = nil
	} else {
		for _, raw := range strings.Split(options.Env["CORS_ORIGINS"], ",") {
			if raw = strings.TrimSpace(raw); raw != "" {
				corsOptions.Origins = append(corsOptions.Origins, raw)
			}
		}
	}
	cors, err := httpmiddleware.NewExpressCORS(corsOptions)
	if err != nil {
		return nil, err
	}
	transport, err := nethttp.New(nethttp.Config{RejectRedirects: true})
	if err != nil {
		return nil, err
	}
	hasher, err := bcrypt.New(password.DefaultBcryptCost(options.Env["SALT_ROUNDS"]))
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
	registry := new(bond.Registry)
	mailer := options.Email
	if mailer == nil && options.EnableMailgun {
		key, domain := credentials["MAILGUN_API_KEY"], options.Env["MAILGUN_DOMAIN"]
		if key == "" && domain == "" && options.AllowLocalMail {
			mailer = new(capture.Provider)
		} else {
			if key == "" || domain == "" {
				return nil, errors.New("default bonds: configure MAILGUN_API_KEY and MAILGUN_DOMAIN")
			}
			base := options.Env["MAILGUN_API_HOST"]
			if base == "" {
				base = "https://api.mailgun.net"
			} else if !strings.Contains(base, "://") {
				base = "https://" + base
			}
			mailer, err = mailgun.New(mailgun.Config{APIKey: key, Domain: domain, BaseURL: base, HTTP: transport, Registry: registry})
			if err != nil {
				return nil, err
			}
		}
	}
	if err := errors.Join(
		bond.Register[config.Provider](registry, config.Category, configenv.NewScoped(options.Env)),
		bond.Register[secrets.Provider](registry, secrets.Category, scopedSecrets{credentials}),
		bond.Register[jwt.Provider](registry, jwt.Category, tokens),
		bond.Register[password.Provider](registry, password.Category, hasher),
		bond.Register[twofactor.Provider](registry, twofactor.Category, totp.Provider{}),
		bond.Register[httpclient.Client](registry, httpclient.Category, transport),
		bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.ExpressBodyParser),
		bond.Register(registry, httpmiddleware.JSONParserCategory, standardJSON),
		bond.Register(registry, httpmiddleware.UploadParserCategory, httpmiddleware.NewUploadParser),
		bond.Register(registry, httpmiddleware.CookieParserCategory, cookies),
		bond.Register(registry, httpmiddleware.CookieFactoryCategory, httpmiddleware.NewCookieParser),
		bond.Register(registry, httpmiddleware.CORSCategory, cors),
		bond.Register(registry, httpmiddleware.CORSFactoryCategory, httpmiddleware.NewExpressCORS),
		bond.Register(registry, defaulthttp.ErrorResponderCategory, defaulthttp.ExpressErrorResponder(registry)),
		bond.Register(registry, ratelimit.Category, limits),
	); err != nil {
		return nil, err
	}
	if options.Database != nil {
		if err := registerDatabase(registry, options.Database, options.Store); err != nil {
			return nil, err
		}
		if err := SetupServiceDevice(registry, options.Database, options.Clock); err != nil {
			return nil, err
		}
	}
	if mailer != nil {
		if err := bond.Register[emails.Transport](registry, emails.Category, mailer); err != nil {
			return nil, err
		}
	}
	return registry, nil
}

// SetupServiceDevice bonds the device service backed by pool into registry.
func SetupServiceDevice(registry *bond.Registry, pool database.Pool, clock func() time.Time) error {
	if pool == nil {
		return errors.New("default bonds: device service requires a database pool")
	}
	return bond.Replace(registry, device.Category, device.New(pool, clock, analytics.NewBondProxy(registry)))
}

// SetupPaymentServices bonds the plan catalog and verified payment record ledger.
func SetupPaymentServices(registry *bond.Registry, plans payments.PlanService, records payments.RecordService) error {
	if plans == nil || records == nil {
		return errors.New("default bonds: plan and payment record services are required")
	}
	return errors.Join(
		bond.Replace[payments.PlanService](registry, payments.PlanCategory, plans),
		bond.Replace[payments.RecordService](registry, payments.RecordCategory, records),
	)
}

// SetupEmailsCapture unconditionally bonds the in-memory capture email transport.
func SetupEmailsCapture(registry *bond.Registry) (*capture.Provider, error) {
	provider := new(capture.Provider)
	if err := bond.Replace[emails.Transport](registry, emails.Category, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupRateLimitMemory bonds the in-process memory rate limiter.
func SetupRateLimitMemory(registry *bond.Registry, clock func() time.Time) (*memory.Provider, error) {
	provider, err := memory.New(memory.Config{Clock: clock})
	if err != nil {
		return nil, err
	}
	if err := bond.Replace[ratelimit.Provider](registry, ratelimit.Category, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

type noopAnalytics struct{}

func (noopAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (noopAnalytics) Track(context.Context, analytics.Event) error   { return nil }
func (noopAnalytics) Page(context.Context, analytics.PageView) error { return nil }

// SetupDefaultAnalytics bonds a no-op analytics provider so analytics calls succeed.
func SetupDefaultAnalytics(registry *bond.Registry) error {
	return analytics.SetProvider(registry, noopAnalytics{})
}

// NonProdDefaultModel returns the explicit env override if set, cheapModel outside
// production, or empty string in production so the provider's own default applies.
func NonProdDefaultModel(env map[string]string, envVar, cheapModel string) string {
	if explicit := env[envVar]; explicit != "" {
		return explicit
	}
	if env["NODE_ENV"] != "production" {
		return cheapModel
	}
	return ""
}

func standardJSON(options httpmiddleware.JSONBodyOptions) (func(http.Handler) http.Handler, error) {
	return httpmiddleware.NewExpressJSONParser(httpmiddleware.ExpressJSONOptions{MaxBytes: options.MaxBytes, Strict: options.Strict, Types: options.Types})
}

func registerDatabase(registry *bond.Registry, pool database.Pool, store database.DataStore) error {
	if err := errors.Join(bond.Register(registry, database.Category, pool), bond.Register(registry, database.StoreCategory, store)); err != nil {
		return err
	}
	if migrator, ok := pool.(database.MigrationProvider); ok {
		return database.SetMigrator(registry, migrator.RunMigrations)
	}
	return nil
}

type scopedSecrets struct{ values map[string]string }

func (scopedSecrets) Name() string                       { return "scoped-env" }
func (scopedSecrets) Available(ctx context.Context) bool { return ctx.Err() == nil }
func (scopedSecrets) String() string                     { return "scoped secret values" }
func (p scopedSecrets) GoString() string                 { return p.String() }

func (p scopedSecrets) Get(ctx context.Context, key string) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if !secrets.ValidKey(key) {
		return "", false, secrets.ErrInvalidName
	}
	value, found := p.values[key]
	return value, found, nil
}

func (p scopedSecrets) GetMany(ctx context.Context, keys []string) (map[string]string, error) {
	result := make(map[string]string, len(keys))
	for _, key := range keys {
		value, found, err := p.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		if found {
			result[key] = value
		}
	}
	return result, ctx.Err()
}
