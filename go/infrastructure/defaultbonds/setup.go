package defaultbonds

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"

	aianthropic "github.com/molecule-dev/molecule/go/bonds/ai/anthropic"
	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	aispeechopenai "github.com/molecule-dev/molecule/go/bonds/aispeech/openai"
	auditdb "github.com/molecule-dev/molecule/go/bonds/audit/database"
	cachememory "github.com/molecule-dev/molecule/go/bonds/cache/memory"
	cacheredis "github.com/molecule-dev/molecule/go/bonds/cache/redis"
	configenv "github.com/molecule-dev/molecule/go/bonds/config/env"
	croninprocess "github.com/molecule-dev/molecule/go/bonds/cron/inprocess"
	"github.com/molecule-dev/molecule/go/bonds/database/pglite"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	dbsqlite "github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
	embeddingsopenai "github.com/molecule-dev/molecule/go/bonds/embeddings/openai"
	encryptionaes "github.com/molecule-dev/molecule/go/bonds/encryption/aes"
	errortrackingconsole "github.com/molecule-dev/molecule/go/bonds/errortracking/console"
	errortrackingsentry "github.com/molecule-dev/molecule/go/bonds/errortracking/sentry"
	geogoogle "github.com/molecule-dev/molecule/go/bonds/geolocation/google"
	geomapbox "github.com/molecule-dev/molecule/go/bonds/geolocation/mapbox"
	geonominatim "github.com/molecule-dev/molecule/go/bonds/geolocation/nominatim"
	httpfetch "github.com/molecule-dev/molecule/go/bonds/http/fetch"
	"github.com/molecule-dev/molecule/go/bonds/image/sharp"
	importexportcsv "github.com/molecule-dev/molecule/go/bonds/importexport/csv"
	"github.com/molecule-dev/molecule/go/bonds/jwt/jsonwebtoken"
	mediastreaminghls "github.com/molecule-dev/molecule/go/bonds/mediastreaming/hls"
	notificationswebhook "github.com/molecule-dev/molecule/go/bonds/notifications/webhook"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	paymentscapture "github.com/molecule-dev/molecule/go/bonds/payments/capture"
	paymentsstripe "github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	permissionscustom "github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	pushcapture "github.com/molecule-dev/molecule/go/bonds/pushnotifications/capture"
	pushwebpush "github.com/molecule-dev/molecule/go/bonds/pushnotifications/webpush"
	queuememory "github.com/molecule-dev/molecule/go/bonds/queue/memory"
	queueredis "github.com/molecule-dev/molecule/go/bonds/queue/redis"
	realtimesocketio "github.com/molecule-dev/molecule/go/bonds/realtime/socketio"
	realtimesse "github.com/molecule-dev/molecule/go/bonds/realtime/sse"
	realtimews "github.com/molecule-dev/molecule/go/bonds/realtime/ws"
	reportdb "github.com/molecule-dev/molecule/go/bonds/reporting/database"
	"github.com/molecule-dev/molecule/go/bonds/search/meilisearch"
	searchpostgres "github.com/molecule-dev/molecule/go/bonds/search/postgres"
	searchsqlite "github.com/molecule-dev/molecule/go/bonds/search/sqlite"
	secretsenv "github.com/molecule-dev/molecule/go/bonds/secrets/env"
	"github.com/molecule-dev/molecule/go/bonds/twofactor/totp"
	uploadsfs "github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	uploadss3 "github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pgvector"
	webhookhttp "github.com/molecule-dev/molecule/go/bonds/webhook/http"
	workflowdb "github.com/molecule-dev/molecule/go/bonds/workflow/database"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/audit"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/core/importexport"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/mediastreaming"
	"github.com/molecule-dev/molecule/go/core/notifications"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/core/reporting"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/core/workflow"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		return env[key]
	}
	return os.Getenv(key)
}

func devFallbackAllowed(env map[string]string) bool {
	return !strings.EqualFold(lookupEnv(env, "NODE_ENV"), "production")
}

func logDevFallback(ctx context.Context, registry *bond.Registry, category, missing, fallback string) {
	if registry == nil {
		return
	}
	log, ok := bond.Get[logger.Logger](registry, logger.Category)
	if !ok || log == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	log.Log(ctx, logger.Info, fmt.Sprintf(
		"bonds: %s not set — wiring %s for %s (zero-credential development default; the boot config report lists what production needs)",
		missing, fallback, category,
	))
}

func replaceDatabase(registry *bond.Registry, pool database.Pool, store database.DataStore) error {
	if pool == nil {
		return errors.New("default bonds: database pool is required")
	}
	if store == nil {
		if stores, ok := pool.(database.Stores); ok {
			store = stores.DataStore()
		}
	}
	if store == nil {
		return errors.New("default bonds: database store is required")
	}
	if err := errors.Join(
		bond.Replace[database.Pool](registry, database.Category, pool),
		bond.Replace[database.DataStore](registry, database.StoreCategory, store),
	); err != nil {
		return err
	}
	if migrator, ok := pool.(database.MigrationProvider); ok {
		return database.SetMigrator(registry, migrator.RunMigrations)
	}
	return nil
}

// SetupConfigEnv wires the environment configuration provider into registry.
// When env is non-nil, an isolated scoped provider is registered; otherwise the
// process environment provider is used.
func SetupConfigEnv(registry *bond.Registry, env map[string]string) error {
	if env != nil {
		return bond.Replace[config.Provider](registry, config.Category, configenv.NewScoped(env))
	}
	return bond.Replace[config.Provider](registry, config.Category, configenv.Provider{})
}

// SetupSecretsEnv wires the layered environment secrets provider into registry.
func SetupSecretsEnv(registry *bond.Registry, cfg ...secretsenv.Config) (*secretsenv.Provider, error) {
	var c secretsenv.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider := secretsenv.New(c)
	if err := bond.Replace[secrets.Provider](registry, secrets.Category, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupDatabasePostgresql opens and bonds the PostgreSQL pool, store, and migrator.
func SetupDatabasePostgresql(ctx context.Context, registry *bond.Registry, cfg ...postgresql.Config) (*postgresql.Pool, error) {
	var (
		pool *postgresql.Pool
		err  error
	)
	if len(cfg) > 0 {
		pool, err = postgresql.OpenConfig(ctx, cfg[0])
	} else {
		pool, err = postgresql.OpenFromEnvironment(ctx)
	}
	if err != nil {
		return nil, err
	}
	if err := replaceDatabase(registry, pool, pool.DataStore()); err != nil {
		return nil, errors.Join(err, pool.Close())
	}
	return pool, nil
}

// SetupDatabasePglite opens and bonds the embedded PGlite pool, store, and migrator.
func SetupDatabasePglite(ctx context.Context, registry *bond.Registry, cfg ...pglite.EmbeddedConfig) (*pglite.EmbeddedPool, error) {
	var c pglite.EmbeddedConfig
	if len(cfg) > 0 {
		c = cfg[0]
	}
	pool, err := pglite.OpenEmbedded(ctx, c)
	if err != nil {
		return nil, err
	}
	if err := replaceDatabase(registry, pool, pool.DataStore()); err != nil {
		return nil, errors.Join(err, pool.Close())
	}
	return pool, nil
}

// SetupDatabasePglitePool bonds an already opened PGlite pool, its store, and its migrator.
func SetupDatabasePglitePool(registry *bond.Registry, pool *pglite.Pool) error {
	if pool == nil {
		return errors.New("default bonds: PGlite pool is required")
	}
	return replaceDatabase(registry, pool, pool.DataStore())
}

// PgliteMigrator is satisfied by *pglite.Pool and *pglite.EmbeddedPool.
type PgliteMigrator interface {
	CreateMigrator(files fs.FS, directory string) func(context.Context) ([]pglite.MigrationResult, error)
}

// CreateMigrator returns a migration runner that applies *.sql files from
// migrationsDir and each extraDir in order against pool. Missing directories
// count as empty.
func CreateMigrator(pool database.MigrationProvider, files fs.FS, migrationsDir string, extraDirs ...string) func(context.Context) error {
	dirs := append([]string{migrationsDir}, extraDirs...)
	return func(ctx context.Context) error {
		if pool == nil {
			return errors.New("default bonds: migration provider is required")
		}
		if files == nil {
			return errors.New("default bonds: migration filesystem is required")
		}
		for _, dir := range dirs {
			if _, err := fs.Stat(files, dir); errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err := pool.RunMigrations(ctx, files, dir, database.MigrationOptions{}); err != nil {
				return err
			}
		}
		return nil
	}
}

// CreateMigratorPglite returns a migration runner that applies *.sql files from
// migrationsDir and each extraDir in order against pool. Missing directories
// count as empty, matching createMigratorPglite in @molecule/api-bonds-default-express.
func CreateMigratorPglite(pool PgliteMigrator, files fs.FS, migrationsDir string, extraDirs ...string) func(context.Context) ([]pglite.MigrationResult, error) {
	dirs := append([]string{migrationsDir}, extraDirs...)
	return func(ctx context.Context) ([]pglite.MigrationResult, error) {
		if pool == nil {
			return nil, errors.New("default bonds: PGlite pool is required")
		}
		var all []pglite.MigrationResult
		for _, dir := range dirs {
			results, err := pool.CreateMigrator(files, dir)(ctx)
			all = append(all, results...)
			if err != nil {
				return all, err
			}
		}
		return all, nil
	}
}

// SetupJwtJsonwebtoken wires jsonwebtoken as both the session JWT provider and claims provider.
func SetupJwtJsonwebtoken(ctx context.Context, registry *bond.Registry, cfg ...jsonwebtoken.Config) (*jsonwebtoken.Provider, error) {
	var (
		provider *jsonwebtoken.Provider
		err      error
	)
	if len(cfg) > 0 && (len(cfg[0].SigningKey) > 0 || len(cfg[0].VerificationKey) > 0) {
		provider, err = jsonwebtoken.New(cfg[0])
	} else {
		var c jsonwebtoken.Config
		if len(cfg) > 0 {
			c = cfg[0]
		}
		provider, err = jsonwebtoken.NewFromEnv(ctx, c)
	}
	if err != nil {
		return nil, err
	}
	if err := errors.Join(
		bond.Replace[jwt.Provider](registry, jwt.Category, provider.Sessions()),
		bond.Replace[jwt.ClaimsProvider](registry, jwt.ClaimsCategory, provider),
	); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupMiddlewareBodyParserExpress wires Express-compatible body, JSON, and upload parsers.
func SetupMiddlewareBodyParserExpress(registry *bond.Registry) error {
	return errors.Join(
		bond.Replace(registry, httpmiddleware.BodyParserCategory, httpmiddleware.ExpressBodyParser),
		bond.Replace(registry, httpmiddleware.JSONParserCategory, standardJSON),
		bond.Replace(registry, httpmiddleware.UploadParserCategory, httpmiddleware.NewUploadParser),
	)
}

// SetupMiddlewareCookieParserExpress wires Express-compatible cookie parsing middleware and factory.
func SetupMiddlewareCookieParserExpress(registry *bond.Registry, opts ...httpmiddleware.CookieOptions) error {
	var o httpmiddleware.CookieOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	cookies, err := httpmiddleware.NewCookieParser(o)
	if err != nil {
		return err
	}
	return errors.Join(
		bond.Replace(registry, httpmiddleware.CookieParserCategory, cookies),
		bond.Replace(registry, httpmiddleware.CookieFactoryCategory, httpmiddleware.NewCookieParser),
	)
}

// SetupMiddlewareCorsExpress wires Express-compatible CORS middleware and factory.
func SetupMiddlewareCorsExpress(registry *bond.Registry, opts ...httpmiddleware.CORSOptions) error {
	var o httpmiddleware.CORSOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	cors, err := httpmiddleware.NewExpressCORS(o)
	if err != nil {
		return err
	}
	return errors.Join(
		bond.Replace(registry, httpmiddleware.CORSCategory, cors),
		bond.Replace(registry, httpmiddleware.CORSFactoryCategory, httpmiddleware.NewExpressCORS),
	)
}

// SetupPasswordBcrypt wires the bcrypt password provider using SALT_ROUNDS when set.
func SetupPasswordBcrypt(registry *bond.Registry, env map[string]string) error {
	hasher, err := bcrypt.New(password.DefaultBcryptCost(lookupEnv(env, "SALT_ROUNDS")))
	if err != nil {
		return err
	}
	return bond.Replace[password.Provider](registry, password.Category, hasher)
}

// SetupTwoFactorOtplib wires the TOTP two-factor authentication provider.
func SetupTwoFactorOtplib(registry *bond.Registry) error {
	return bond.Replace[twofactor.Provider](registry, twofactor.Category, totp.Provider{})
}

// SetupServicePayment bonds the plan catalog and verified payment record ledger.
func SetupServicePayment(registry *bond.Registry, plans payments.PlanService, records payments.RecordService) error {
	return SetupPaymentServices(registry, plans, records)
}

// SetupEmailsMailgun wires Mailgun into emails.Category with registry telemetry,
// falling back to in-memory email capture outside production when credentials are absent.
func SetupEmailsMailgun(ctx context.Context, registry *bond.Registry, env map[string]string, cfg ...mailgun.Config) (emails.Transport, error) {
	var c mailgun.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.APIKey == "" {
		c.APIKey = lookupEnv(env, "MAILGUN_API_KEY")
	}
	if c.Domain == "" {
		c.Domain = lookupEnv(env, "MAILGUN_DOMAIN")
	}
	if c.BaseURL == "" {
		c.BaseURL = lookupEnv(env, "MAILGUN_API_HOST")
	}
	if devFallbackAllowed(env) && (c.APIKey == "" || c.Domain == "") {
		logDevFallback(ctx, registry, "emails", "MAILGUN_API_KEY/MAILGUN_DOMAIN", "@molecule/api-emails-capture")
		return SetupEmailsCapture(registry)
	}
	if c.Registry == nil {
		c.Registry = registry
	}
	provider, err := mailgun.New(c)
	if err != nil {
		return nil, err
	}
	if err := bond.Replace[emails.Transport](registry, emails.Category, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupPaymentsStripe registers Stripe as the named "stripe" payments provider.
func SetupPaymentsStripe(registry *bond.Registry, env map[string]string, cfg ...paymentsstripe.Config) (*paymentsstripe.Provider, error) {
	var c paymentsstripe.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.APIKey == "" {
		c.APIKey = lookupEnv(env, "STRIPE_SECRET_KEY")
	}
	if c.WebhookSecret == "" {
		c.WebhookSecret = lookupEnv(env, "STRIPE_WEBHOOK_SECRET")
	}
	if c.ConnectWebhookSecret == "" {
		c.ConnectWebhookSecret = lookupEnv(env, "STRIPE_CONNECT_WEBHOOK_SECRET")
	}
	provider, err := paymentsstripe.New(c)
	if err != nil {
		return nil, err
	}
	if err := bond.ReplaceNamed(registry, payments.Category, "stripe", provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupPaymentsCapture registers the simulated in-memory payments provider under
// the named "stripe" rail so billing routes and verification endpoints work unchanged.
func SetupPaymentsCapture(registry *bond.Registry, cfg ...paymentscapture.Config) (*paymentscapture.Provider, error) {
	var c paymentscapture.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := paymentscapture.New(c)
	if err != nil {
		return nil, err
	}
	if err := bond.ReplaceNamed(registry, payments.Category, "stripe", provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SearchMeilisearchOptions configures SetupSearchMeilisearch and its non-production fallback.
type SearchMeilisearchOptions struct {
	Meilisearch  meilisearch.Config
	Pool         database.Pool
	Postgres     searchpostgres.Config
	PreferSQLite bool
}

// SetupSearchMeilisearch wires Meilisearch into search.Category, falling back outside
// production when MEILISEARCH_URL is unset to SQLite FTS5 (when the database pool is
// SQLite or PreferSQLite is set) or PostgreSQL tsvector search.
func SetupSearchMeilisearch(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...SearchMeilisearchOptions) (search.Provider, error) {
	var o SearchMeilisearchOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Meilisearch.URL == "" {
		o.Meilisearch.URL = lookupEnv(env, "MEILISEARCH_URL")
	}
	if o.Meilisearch.APIKey == "" {
		o.Meilisearch.APIKey = lookupEnv(env, "MEILISEARCH_API_KEY")
	}
	if devFallbackAllowed(env) && o.Meilisearch.URL == "" && o.Meilisearch.Client == nil {
		pool := o.Pool
		if pool == nil {
			pool = o.Postgres.Pool
		}
		if pool == nil {
			pool, _ = bond.Get[database.Pool](registry, database.Category)
		}
		if pool == nil {
			return nil, errors.New("default bonds: search development fallback requires a bonded database pool")
		}
		_, isSQLite := pool.(*dbsqlite.Pool)
		if o.PreferSQLite || isSQLite {
			logDevFallback(ctx, registry, "search", "MEILISEARCH_URL", "@molecule/api-search-sqlite")
			provider, err := searchsqlite.New(pool)
			if err != nil {
				return nil, err
			}
			if err := search.SetProvider(registry, provider); err != nil {
				return nil, err
			}
			return provider, nil
		}
		logDevFallback(ctx, registry, "search", "MEILISEARCH_URL", "@molecule/api-search-postgres")
		pgCfg := o.Postgres
		pgCfg.Pool = pool
		provider, err := searchpostgres.New(pgCfg)
		if err != nil {
			return nil, err
		}
		if err := search.SetProvider(registry, provider); err != nil {
			return nil, err
		}
		return provider, nil
	}
	provider, err := meilisearch.New(o.Meilisearch)
	if err != nil {
		return nil, err
	}
	if err := search.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// UploadsS3Options configures SetupUploadsS3 and its non-production filesystem fallback.
type UploadsS3Options struct {
	S3            uploadss3.Config
	FilesystemDir string
	MaxBytes      int64
}

// SetupUploadsS3 wires S3 object storage into uploads.Category, falling back outside
// production to local filesystem uploads when AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
// or AWS_S3_BUCKET is unset.
func SetupUploadsS3(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...UploadsS3Options) (uploads.Provider, error) {
	var o UploadsS3Options
	if len(opts) > 0 {
		o = opts[0]
	}
	s3Cfg := o.S3
	if s3Cfg.AccessKeyID == "" {
		s3Cfg.AccessKeyID = lookupEnv(env, "AWS_ACCESS_KEY_ID")
	}
	if s3Cfg.SecretAccessKey == "" {
		s3Cfg.SecretAccessKey = lookupEnv(env, "AWS_SECRET_ACCESS_KEY")
	}
	if s3Cfg.SessionToken == "" {
		s3Cfg.SessionToken = lookupEnv(env, "AWS_SESSION_TOKEN")
	}
	if s3Cfg.Bucket == "" {
		s3Cfg.Bucket = lookupEnv(env, "AWS_S3_BUCKET")
	}
	if s3Cfg.Region == "" {
		s3Cfg.Region = lookupEnv(env, "AWS_REGION")
	}
	if s3Cfg.Endpoint == "" {
		s3Cfg.Endpoint = lookupEnv(env, "AWS_S3_ENDPOINT")
	}
	if s3Cfg.Prefix == "" {
		s3Cfg.Prefix = lookupEnv(env, "AWS_S3_PREFIX")
	}
	if s3Cfg.MaxBytes == 0 && o.MaxBytes > 0 {
		s3Cfg.MaxBytes = o.MaxBytes
	}
	if devFallbackAllowed(env) && (s3Cfg.AccessKeyID == "" || s3Cfg.SecretAccessKey == "" || s3Cfg.Bucket == "") {
		logDevFallback(ctx, registry, "uploads", "AWS_* / AWS_S3_BUCKET", "@molecule/api-uploads-filesystem")
		dir := o.FilesystemDir
		if dir == "" {
			dir = lookupEnv(env, "FILE_UPLOAD_PATH")
		}
		if dir == "" {
			dir = uploadsfs.DefaultDirectory
		}
		provider, err := uploadsfs.Open(ctx, dir, o.MaxBytes)
		if err != nil {
			return nil, err
		}
		if err := uploads.SetProvider(registry, provider); err != nil {
			return nil, errors.Join(err, provider.Close())
		}
		return provider, nil
	}
	provider, err := uploadss3.Open(ctx, s3Cfg)
	if err != nil {
		return nil, err
	}
	if err := uploads.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupImageSharp wires the Sharp-compatible local image processor into image.Category.
func SetupImageSharp(registry *bond.Registry, cfg ...sharp.Config) (*sharp.Provider, error) {
	var c sharp.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := sharp.New(c)
	if err != nil {
		return nil, err
	}
	if err := image.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupPermissionsCustom wires the in-memory RBAC/ABAC provider into permissions.Category.
func SetupPermissionsCustom(registry *bond.Registry, cfg ...permissionscustom.Config) (*permissionscustom.Provider, error) {
	var c permissionscustom.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider := permissionscustom.New(c)
	if err := permissions.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupReportingDatabase wires the SQL reporting provider into reporting.Category.
// If cfg.Pool is nil, the bonded database pool from registry is used.
func SetupReportingDatabase(registry *bond.Registry, cfg ...reportdb.Config) (*reportdb.Provider, error) {
	var c reportdb.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.Pool == nil {
		c.Pool, _ = bond.Get[database.Pool](registry, database.Category)
	}
	provider, err := reportdb.New(c)
	if err != nil {
		return nil, err
	}
	if err := reporting.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupRealtimeSocketio wires a deferred-attach Socket.IO realtime provider into
// realtime.Category and returns a ServerCreatedHook that attaches it to the HTTP server.
func SetupRealtimeSocketio(registry *bond.Registry, cfg ...realtimesocketio.Config) (*realtimesocketio.Provider, defaulthttp.ServerCreatedHook, error) {
	var c realtimesocketio.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := realtimesocketio.New(c)
	if err != nil {
		return nil, nil, err
	}
	if err := bond.Replace[realtime.Provider](registry, realtime.Category, provider); err != nil {
		return nil, nil, errors.Join(err, provider.Close())
	}
	hook := func(ctx context.Context, server *http.Server) error {
		return provider.AttachHTTPServer(ctx, server)
	}
	return provider, hook, nil
}

// SetupRealtimeWs wires a deferred-attach WebSocket realtime provider into
// realtime.Category and returns a ServerCreatedHook that attaches it to the HTTP server.
func SetupRealtimeWs(registry *bond.Registry, cfg ...realtimews.Config) (*realtimews.Provider, defaulthttp.ServerCreatedHook, error) {
	var c realtimews.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := realtimews.New(c)
	if err != nil {
		return nil, nil, err
	}
	if err := bond.Replace[realtime.Provider](registry, realtime.Category, provider); err != nil {
		return nil, nil, errors.Join(err, provider.Close())
	}
	hook := func(ctx context.Context, server *http.Server) error {
		return provider.AttachHTTPServer(ctx, server)
	}
	return provider, hook, nil
}

// SetupRealtimeSse wires a deferred-attach SSE realtime provider into
// realtime.Category and returns a ServerCreatedHook that attaches it to the HTTP server.
func SetupRealtimeSse(registry *bond.Registry, cfg ...realtimesse.Config) (*realtimesse.Provider, defaulthttp.ServerCreatedHook, error) {
	var c realtimesse.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := realtimesse.New(c)
	if err != nil {
		return nil, nil, err
	}
	if err := bond.Replace[realtime.Provider](registry, realtime.Category, provider); err != nil {
		return nil, nil, errors.Join(err, provider.Close())
	}
	hook := func(ctx context.Context, server *http.Server) error {
		return provider.AttachHTTPServer(ctx, server)
	}
	return provider, hook, nil
}

// SetupCronNodeCron wires the in-process cron scheduler into cron.Category.
func SetupCronNodeCron(registry *bond.Registry, cfg ...croninprocess.Config) (*croninprocess.Provider, error) {
	var c croninprocess.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.Logger == nil && registry != nil {
		c.Logger = logger.NewBondProxy(registry, nil)
	}
	provider, err := croninprocess.New(c)
	if err != nil {
		return nil, err
	}
	if err := cron.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupEncryptionAes wires AES-256-GCM encryption into encryption.Category.
func SetupEncryptionAes(registry *bond.Registry, env map[string]string, cfg ...encryptionaes.Config) (*encryptionaes.Provider, error) {
	var (
		provider *encryptionaes.Provider
		err      error
	)
	if len(cfg) > 0 {
		c := cfg[0]
		if c.Key == "" {
			c.Key = lookupEnv(env, "ENCRYPTION_KEY")
		}
		provider, err = encryptionaes.New(c)
	} else if env != nil {
		provider, err = encryptionaes.New(encryptionaes.Config{Key: env["ENCRYPTION_KEY"]})
	} else {
		provider, err = encryptionaes.NewFromEnv(encryptionaes.Config{})
	}
	if err != nil {
		return nil, err
	}
	if err := encryption.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// PushWebPushOptions configures SetupPushNotificationsWebPush and its non-production fallback.
type PushWebPushOptions struct {
	WebPush pushwebpush.Config
	Capture pushcapture.Config
}

// SetupPushNotificationsWebPush wires Web Push into pushnotifications.Category,
// falling back outside production to in-memory push capture when VAPID_PUBLIC_KEY
// or VAPID_PRIVATE_KEY is unset.
func SetupPushNotificationsWebPush(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...PushWebPushOptions) (pushnotifications.Provider, error) {
	var o PushWebPushOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	pub := lookupEnv(env, "VAPID_PUBLIC_KEY")
	priv := lookupEnv(env, "VAPID_PRIVATE_KEY")
	subject := lookupEnv(env, "VAPID_EMAIL")
	if o.WebPush.VAPID != nil {
		if o.WebPush.VAPID.PublicKey != "" {
			pub = o.WebPush.VAPID.PublicKey
		}
		if o.WebPush.VAPID.PrivateKey != "" {
			priv = o.WebPush.VAPID.PrivateKey
		}
		if o.WebPush.VAPID.Subject != "" {
			subject = o.WebPush.VAPID.Subject
		}
	}
	if devFallbackAllowed(env) && (pub == "" || priv == "") {
		logDevFallback(ctx, registry, "push-notifications", "VAPID_*", "@molecule/api-push-capture")
		provider := pushcapture.New(o.Capture)
		if err := pushnotifications.SetProvider(registry, provider); err != nil {
			return nil, err
		}
		return provider, nil
	}
	wpCfg := o.WebPush
	if wpCfg.VAPID == nil && pub != "" && priv != "" {
		wpCfg.VAPID = &pushnotifications.VAPIDConfig{
			Subject: subject,
			VAPIDKeys: pushnotifications.VAPIDKeys{
				PublicKey:  pub,
				PrivateKey: priv,
			},
		}
	}
	provider, err := pushwebpush.New(wpCfg)
	if err != nil {
		return nil, err
	}
	if err := pushnotifications.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupImportExportCsv wires the CSV/JSON/Excel import-export provider into importexport.Category.
// If cfg.Store is nil, the bonded database data store from registry is used.
func SetupImportExportCsv(registry *bond.Registry, cfg ...importexportcsv.Config) (*importexportcsv.Provider, error) {
	var c importexportcsv.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.Store == nil {
		c.Store, _ = bond.Get[database.DataStore](registry, database.StoreCategory)
	}
	provider, err := importexportcsv.New(c)
	if err != nil {
		return nil, err
	}
	if err := bond.Replace[importexport.Provider](registry, importexport.Category, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

type lazyAIProvider struct {
	name  string
	build func() (ai.Provider, error)

	mu       sync.Mutex
	instance ai.Provider
}

func (p *lazyAIProvider) Name() string { return p.name }

func (p *lazyAIProvider) Chat(ctx context.Context, input ai.Chat, emit ai.Emit) error {
	p.mu.Lock()
	inst := p.instance
	if inst == nil {
		built, err := p.build()
		if err != nil {
			p.mu.Unlock()
			return err
		}
		p.instance = built
		inst = built
	}
	p.mu.Unlock()
	return inst.Chat(ctx, input, emit)
}

// SetupAiAnthropic registers Anthropic as the named "anthropic" AI chat provider
// and fills the default chat slot when none is bonded yet. When ANTHROPIC_API_KEY
// is not yet set for the official endpoint, construction is deferred until first use
// so processes with optional AI features still boot cleanly.
func SetupAiAnthropic(registry *bond.Registry, env map[string]string, cfg ...aianthropic.Config) (ai.Provider, error) {
	var c aianthropic.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.APIKey == "" {
		c.APIKey = lookupEnv(env, "ANTHROPIC_API_KEY")
	}
	if c.BaseURL == "" {
		c.BaseURL = lookupEnv(env, "ANTHROPIC_BASE_URL")
	}
	var provider ai.Provider
	officialBase := c.BaseURL == "" || strings.EqualFold(strings.TrimRight(c.BaseURL, "/"), "https://api.anthropic.com")
	if c.APIKey != "" || !officialBase || c.Transport != nil {
		built, err := aianthropic.New(c)
		if err != nil {
			return nil, err
		}
		provider = built
	} else {
		baseCfg := c
		provider = &lazyAIProvider{
			name: "anthropic",
			build: func() (ai.Provider, error) {
				resolved := baseCfg
				if resolved.APIKey == "" {
					resolved.APIKey = lookupEnv(env, "ANTHROPIC_API_KEY")
				}
				if resolved.BaseURL == "" {
					resolved.BaseURL = lookupEnv(env, "ANTHROPIC_BASE_URL")
				}
				return aianthropic.New(resolved)
			},
		}
	}
	if err := bond.ReplaceNamedWithDefault[ai.Provider](registry, ai.Category, "anthropic", provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupAiOpenai registers OpenAI as the named "openai" AI chat provider and fills
// the default chat slot when none is bonded yet. Outside production it defaults to
// "gpt-4o-mini" unless OPENAI_TEXT_MODEL or cfg.DefaultModel overrides it; construction
// is deferred until first use when OPENAI_API_KEY is absent so optional AI apps still boot.
func SetupAiOpenai(registry *bond.Registry, env map[string]string, cfg ...opencompat.Config) (ai.Provider, error) {
	lookup := func(key string) string { return lookupEnv(env, key) }
	resolved, err := opencompat.ConfigurationWithLookup("openai", lookup)
	if err != nil {
		return nil, err
	}
	if model := NonProdDefaultModel(envSnapshot(env), "OPENAI_TEXT_MODEL", "gpt-4o-mini"); model != "" {
		resolved.DefaultModel = model
	}
	if len(cfg) > 0 {
		override := cfg[0]
		if override.Name != "" {
			resolved.Name = override.Name
		}
		if override.Endpoint != "" {
			resolved.Endpoint = override.Endpoint
		}
		if override.DefaultModel != "" {
			resolved.DefaultModel = override.DefaultModel
		}
		if override.APIKey != "" {
			resolved.APIKey = override.APIKey
		}
		if override.API != "" {
			resolved.API = override.API
		}
		if override.MaxTokens != 0 {
			resolved.MaxTokens = override.MaxTokens
		}
		if override.AllowAnonymous {
			resolved.AllowAnonymous = true
		}
		if override.Timeout != 0 {
			resolved.Timeout = override.Timeout
		}
		if override.Client != nil {
			resolved.Client = override.Client
		}
		if override.OnRateLimit != nil {
			resolved.OnRateLimit = override.OnRateLimit
		}
		if override.OnStreamStall != nil {
			resolved.OnStreamStall = override.OnStreamStall
		}
	}
	var provider ai.Provider
	if resolved.APIKey != "" || resolved.AllowAnonymous || resolved.Client != nil {
		built, err := opencompat.New(resolved)
		if err != nil {
			return nil, err
		}
		provider = built
	} else {
		baseCfg := resolved
		provider = &lazyAIProvider{
			name: "openai",
			build: func() (ai.Provider, error) {
				next := baseCfg
				if next.APIKey == "" {
					next.APIKey = lookupEnv(env, "OPENAI_API_KEY")
				}
				return opencompat.New(next)
			},
		}
	}
	if err := bond.ReplaceNamedWithDefault[ai.Provider](registry, ai.Category, "openai", provider); err != nil {
		return nil, err
	}
	return provider, nil
}

func envSnapshot(env map[string]string) map[string]string {
	if env != nil {
		return env
	}
	return map[string]string{
		"NODE_ENV":               os.Getenv("NODE_ENV"),
		"OPENAI_TEXT_MODEL":      os.Getenv("OPENAI_TEXT_MODEL"),
		"OPENAI_EMBEDDING_MODEL": os.Getenv("OPENAI_EMBEDDING_MODEL"),
		"OPENAI_TTS_MODEL":       os.Getenv("OPENAI_TTS_MODEL"),
		"OPENAI_STT_MODEL":       os.Getenv("OPENAI_STT_MODEL"),
	}
}

// SetupAiEmbeddingsOpenai wires OpenAI embeddings into embeddings.Category with the
// non-production cheap model default ("text-embedding-3-small") unless overridden.
func SetupAiEmbeddingsOpenai(registry *bond.Registry, env map[string]string, cfg ...embeddingsopenai.Config) (*embeddingsopenai.Provider, error) {
	var c embeddingsopenai.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.APIKey == "" {
		c.APIKey = lookupEnv(env, "OPENAI_API_KEY")
	}
	if c.BaseURL == "" {
		c.BaseURL = lookupEnv(env, "OPENAI_BASE_URL")
	}
	if c.DefaultModel == "" {
		c.DefaultModel = NonProdDefaultModel(envSnapshot(env), "OPENAI_EMBEDDING_MODEL", "text-embedding-3-small")
	}
	provider, err := embeddingsopenai.New(c)
	if err != nil {
		return nil, err
	}
	if err := embeddings.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupAiVectorStorePgvector opens and wires the pgvector store into vectorstore.Category.
func SetupAiVectorStorePgvector(ctx context.Context, registry *bond.Registry, env map[string]string, cfg ...pgvector.Config) (*pgvector.Provider, error) {
	var c pgvector.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.URL == "" {
		c.URL = lookupEnv(env, "DATABASE_URL")
	}
	provider, err := pgvector.Open(ctx, c)
	if err != nil {
		return nil, err
	}
	if err := vectorstore.SetProvider(registry, provider); err != nil {
		provider.Close()
		return nil, err
	}
	return provider, nil
}

type lazySpeechProvider struct {
	build func() (*aispeechopenai.Provider, error)

	mu       sync.Mutex
	instance *aispeechopenai.Provider
}

var (
	_ aispeech.Provider    = (*lazySpeechProvider)(nil)
	_ aispeech.Synthesizer = (*lazySpeechProvider)(nil)
	_ aispeech.Transcriber = (*lazySpeechProvider)(nil)
	_ aispeech.Translator  = (*lazySpeechProvider)(nil)
)

func (*lazySpeechProvider) Name() string { return "openai" }

func (p *lazySpeechProvider) get() (*aispeechopenai.Provider, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.instance == nil {
		built, err := p.build()
		if err != nil {
			return nil, err
		}
		p.instance = built
	}
	return p.instance, nil
}

func (p *lazySpeechProvider) Synthesize(ctx context.Context, req aispeech.Synthesis) (aispeech.Synthesized, error) {
	inst, err := p.get()
	if err != nil {
		return aispeech.Synthesized{}, err
	}
	return inst.Synthesize(ctx, req)
}

func (p *lazySpeechProvider) Transcribe(ctx context.Context, req aispeech.Transcription) (aispeech.Transcript, error) {
	inst, err := p.get()
	if err != nil {
		return aispeech.Transcript{}, err
	}
	return inst.Transcribe(ctx, req)
}

func (p *lazySpeechProvider) Translate(ctx context.Context, req aispeech.AudioInput) (aispeech.Transcript, error) {
	inst, err := p.get()
	if err != nil {
		return aispeech.Transcript{}, err
	}
	return inst.Translate(ctx, req)
}

// SetupAiSpeechOpenai wires OpenAI speech synthesis/transcription into aispeech.Category
// with non-production cheap defaults ("tts-1", "whisper-1") unless overridden.
// When OPENAI_API_KEY is absent, construction is deferred until first use.
func SetupAiSpeechOpenai(registry *bond.Registry, env map[string]string, cfg ...aispeechopenai.Config) (aispeech.Provider, error) {
	var c aispeechopenai.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	snap := envSnapshot(env)
	if c.APIKey == "" {
		c.APIKey = lookupEnv(env, "OPENAI_API_KEY")
	}
	if c.BaseURL == "" {
		c.BaseURL = lookupEnv(env, "OPENAI_BASE_URL")
	}
	if c.TTSModel == "" {
		c.TTSModel = NonProdDefaultModel(snap, "OPENAI_TTS_MODEL", "tts-1")
	}
	if c.STTModel == "" {
		c.STTModel = NonProdDefaultModel(snap, "OPENAI_STT_MODEL", "whisper-1")
	}
	var provider aispeech.Provider
	if c.APIKey != "" {
		built, err := aispeechopenai.New(c)
		if err != nil {
			return nil, err
		}
		provider = built
	} else {
		baseCfg := c
		provider = &lazySpeechProvider{
			build: func() (*aispeechopenai.Provider, error) {
				next := baseCfg
				if next.APIKey == "" {
					next.APIKey = lookupEnv(env, "OPENAI_API_KEY")
				}
				return aispeechopenai.New(next)
			},
		}
	}
	if err := aispeech.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupAuditDatabase wires the database audit log provider into audit.Category.
// If cfg.Store is nil, the bonded database data store from registry is used.
func SetupAuditDatabase(registry *bond.Registry, cfg ...auditdb.Config) (*auditdb.Provider, error) {
	var c auditdb.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.Store == nil {
		c.Store, _ = bond.Get[database.DataStore](registry, database.StoreCategory)
	}
	provider, err := auditdb.New(c)
	if err != nil {
		return nil, err
	}
	if err := bond.Replace[audit.Provider](registry, audit.Category, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupPdfPdfkit wires the in-process PDF generator into pdf.Category.
func SetupPdfPdfkit(registry *bond.Registry, cfg ...pdfkit.Config) (*pdfkit.Provider, error) {
	var c pdfkit.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := pdfkit.New(c)
	if err != nil {
		return nil, err
	}
	if err := pdf.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// GeolocationMapboxOptions configures SetupGeolocationMapbox and its non-production fallback.
type GeolocationMapboxOptions struct {
	Mapbox    geomapbox.Config
	Nominatim geonominatim.Config
}

// SetupGeolocationMapbox wires Mapbox geolocation into geolocation.Category, falling back
// outside production to OpenStreetMap Nominatim when MAPBOX_ACCESS_TOKEN is unset.
func SetupGeolocationMapbox(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...GeolocationMapboxOptions) (geolocation.Provider, error) {
	var o GeolocationMapboxOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Mapbox.AccessToken == "" {
		o.Mapbox.AccessToken = lookupEnv(env, "MAPBOX_ACCESS_TOKEN")
	}
	if o.Mapbox.BaseURL == "" {
		o.Mapbox.BaseURL = lookupEnv(env, "MAPBOX_BASE_URL")
	}
	if devFallbackAllowed(env) && o.Mapbox.AccessToken == "" {
		logDevFallback(ctx, registry, "geolocation", "MAPBOX_ACCESS_TOKEN", "@molecule/api-geolocation-nominatim")
		provider, err := geonominatim.New(o.Nominatim)
		if err != nil {
			return nil, err
		}
		if err := geolocation.New(registry).SetProvider(provider); err != nil {
			return nil, err
		}
		return provider, nil
	}
	provider, err := geomapbox.New(o.Mapbox)
	if err != nil {
		return nil, err
	}
	if err := geolocation.New(registry).SetProvider(provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// GeolocationGoogleOptions configures SetupGeolocationGoogle and its non-production fallback.
type GeolocationGoogleOptions struct {
	Google    geogoogle.Config
	Nominatim geonominatim.Config
}

// SetupGeolocationGoogle wires Google Maps geolocation into geolocation.Category, falling back
// outside production to OpenStreetMap Nominatim when GOOGLE_MAPS_API_KEY is unset.
func SetupGeolocationGoogle(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...GeolocationGoogleOptions) (geolocation.Provider, error) {
	var o GeolocationGoogleOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Google.APIKey == "" {
		o.Google.APIKey = lookupEnv(env, "GOOGLE_MAPS_API_KEY")
	}
	if o.Google.BaseURL == "" {
		o.Google.BaseURL = lookupEnv(env, "GOOGLE_MAPS_BASE_URL")
	}
	if devFallbackAllowed(env) && o.Google.APIKey == "" {
		logDevFallback(ctx, registry, "geolocation", "GOOGLE_MAPS_API_KEY", "@molecule/api-geolocation-nominatim")
		provider, err := geonominatim.New(o.Nominatim)
		if err != nil {
			return nil, err
		}
		if err := geolocation.New(registry).SetProvider(provider); err != nil {
			return nil, err
		}
		return provider, nil
	}
	provider, err := geogoogle.New(o.Google)
	if err != nil {
		return nil, err
	}
	if err := geolocation.New(registry).SetProvider(provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupErrorTrackingSentry wires Sentry into errortracking.Category.
// Without SENTRY_DSN it installs a documented no-op Sentry provider so apps boot cleanly.
func SetupErrorTrackingSentry(registry *bond.Registry, env map[string]string, cfg ...errortrackingsentry.Config) (*errortrackingsentry.Provider, error) {
	var (
		provider *errortrackingsentry.Provider
		err      error
	)
	if len(cfg) == 0 && env == nil {
		provider = errortrackingsentry.NewFromEnv()
	} else {
		var c errortrackingsentry.Config
		if len(cfg) > 0 {
			c = cfg[0]
		}
		if c.DSN == "" {
			c.DSN = lookupEnv(env, "SENTRY_DSN")
		}
		if c.Environment == "" {
			c.Environment = lookupEnv(env, "SENTRY_ENVIRONMENT")
			if c.Environment == "" {
				c.Environment = lookupEnv(env, "NODE_ENV")
			}
		}
		if c.TracesSampleRate == 0 {
			if raw := strings.TrimSpace(lookupEnv(env, "SENTRY_TRACES_SAMPLE_RATE")); raw != "" {
				if parsed, parseErr := strconv.ParseFloat(raw, 64); parseErr == nil && parsed >= 0 && parsed <= 1 {
					c.TracesSampleRate = parsed
				}
			}
		}
		provider, err = errortrackingsentry.New(c)
		if err != nil {
			return nil, err
		}
	}
	if err := errortracking.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupErrorTrackingConsole wires the structured-logger error tracker into errortracking.Category.
// When log is nil, a bond proxy following the registry's logger is used.
func SetupErrorTrackingConsole(registry *bond.Registry, log logger.Logger) (*errortrackingconsole.Provider, error) {
	if log == nil {
		log = logger.NewBondProxy(registry, nil)
	}
	provider, err := errortrackingconsole.New(log)
	if err != nil {
		return nil, err
	}
	if err := errortracking.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// CacheRedisOptions configures SetupCacheRedis and its non-production memory fallback.
type CacheRedisOptions struct {
	Redis            cacheredis.Config
	Memory           cachememory.Config
	VerifyConnection bool
}

// SetupCacheRedis wires Redis into cache.Category, falling back outside production
// to the in-process LRU memory cache when REDIS_URL is unset.
func SetupCacheRedis(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...CacheRedisOptions) (cache.Store, error) {
	var o CacheRedisOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Redis.URL == "" {
		o.Redis.URL = lookupEnv(env, "REDIS_URL")
	}
	if devFallbackAllowed(env) && o.Redis.URL == "" && o.Redis.Host == "" {
		logDevFallback(ctx, registry, "cache", "REDIS_URL", "@molecule/api-cache-memory")
		provider, err := cachememory.New(o.Memory)
		if err != nil {
			return nil, err
		}
		if err := cache.SetProvider(registry, provider); err != nil {
			return nil, err
		}
		return provider, nil
	}
	if o.Redis.Namespace == "" && o.Redis.TypeScriptPrefix == "" {
		o.Redis.Namespace = lookupEnv(env, "CACHE_NAMESPACE")
		if o.Redis.Namespace == "" {
			o.Redis.Namespace = "molecule"
		}
	}
	var (
		provider cache.Provider
		err      error
	)
	if o.VerifyConnection {
		provider, err = cacheredis.Open(ctx, o.Redis)
	} else {
		provider, err = cacheredis.New(o.Redis)
	}
	if err != nil {
		return nil, err
	}
	if err := cache.SetProvider(registry, provider); err != nil {
		return nil, errors.Join(err, provider.Close())
	}
	return provider, nil
}

// SetupQueueMemory wires the zero-credential in-process queue into queue.Category.
func SetupQueueMemory(registry *bond.Registry, cfg ...queuememory.Config) (*queuememory.Provider, error) {
	var c queuememory.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := queuememory.New(c)
	if err != nil {
		return nil, err
	}
	if err := queue.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// QueueRedisOptions configures SetupQueueRedis and its non-production memory fallback.
type QueueRedisOptions struct {
	Redis  queueredis.Config
	Memory queuememory.Config
}

// SetupQueueRedis wires Redis into queue.Category, falling back outside production
// to the in-process memory queue when REDIS_URL is unset.
func SetupQueueRedis(ctx context.Context, registry *bond.Registry, env map[string]string, opts ...QueueRedisOptions) (queue.Source, error) {
	var o QueueRedisOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Redis.URL == "" {
		o.Redis.URL = lookupEnv(env, "REDIS_URL")
	}
	if devFallbackAllowed(env) && o.Redis.URL == "" && o.Redis.Host == "" {
		logDevFallback(ctx, registry, "queue", "REDIS_URL", "@molecule/api-queue-memory")
		return SetupQueueMemory(registry, o.Memory)
	}
	provider, err := queueredis.Open(ctx, o.Redis)
	if err != nil {
		return nil, err
	}
	if err := queue.SetProvider(registry, provider); err != nil {
		return nil, errors.Join(err, provider.Close())
	}
	return provider, nil
}

// SetupWebhookHttp wires the direct HTTP webhook delivery provider into webhook.Category.
func SetupWebhookHttp(registry *bond.Registry, cfg ...webhookhttp.Config) (*webhookhttp.Provider, error) {
	var c webhookhttp.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := webhookhttp.New(c)
	if err != nil {
		return nil, err
	}
	if err := webhook.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupWorkflowDatabase opens and wires the SQL workflow engine into workflow.Category.
// If cfg.Pool is nil, the bonded database pool from registry is used.
func SetupWorkflowDatabase(ctx context.Context, registry *bond.Registry, cfg ...workflowdb.Config) (*workflowdb.Provider, error) {
	var c workflowdb.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.Pool == nil {
		c.Pool, _ = bond.Get[database.Pool](registry, database.Category)
	}
	provider, err := workflowdb.Open(ctx, c)
	if err != nil {
		return nil, err
	}
	if err := workflow.SetProvider(registry, provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupHttpFetch wires the Fetch-compatible outbound HTTP client into httpclient.Category.
func SetupHttpFetch(registry *bond.Registry, cfg ...httpfetch.Config) (*httpfetch.Client, error) {
	var c httpfetch.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	client, err := httpfetch.New(c)
	if err != nil {
		return nil, err
	}
	if err := httpclient.SetClient(registry, client); err != nil {
		return nil, err
	}
	return client, nil
}

// SetupNotificationsWebhook registers the webhook channel as the named "webhook" notifications provider.
func SetupNotificationsWebhook(registry *bond.Registry, env map[string]string, cfg ...notificationswebhook.Config) (*notificationswebhook.Provider, error) {
	var c notificationswebhook.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	if c.URL == "" {
		c.URL = lookupEnv(env, "NOTIFICATIONS_WEBHOOK_URL")
	}
	if c.Secret == "" {
		c.Secret = lookupEnv(env, "NOTIFICATIONS_WEBHOOK_SECRET")
	}
	provider, err := notificationswebhook.New(c)
	if err != nil {
		return nil, err
	}
	if err := notifications.SetProvider(registry, "webhook", provider); err != nil {
		return nil, err
	}
	return provider, nil
}

// SetupMediaStreamingHls opens and wires the local HLS streaming provider into mediastreaming.Category.
func SetupMediaStreamingHls(registry *bond.Registry, cfg ...mediastreaminghls.Config) (*mediastreaminghls.Provider, error) {
	var c mediastreaminghls.Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	provider, err := mediastreaminghls.Open(c)
	if err != nil {
		return nil, err
	}
	if err := mediastreaming.SetProvider(registry, provider); err != nil {
		provider.Close()
		return nil, err
	}
	return provider, nil
}
