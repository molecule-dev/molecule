package defaultbonds_test

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/go-chi/chi/v5"
	aianthropic "github.com/molecule-dev/molecule/go/bonds/ai/anthropic"
	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	aispeechopenai "github.com/molecule-dev/molecule/go/bonds/aispeech/openai"
	auditdb "github.com/molecule-dev/molecule/go/bonds/audit/database"
	cachememory "github.com/molecule-dev/molecule/go/bonds/cache/memory"
	croninprocess "github.com/molecule-dev/molecule/go/bonds/cron/inprocess"
	"github.com/molecule-dev/molecule/go/bonds/database/pglite"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	emailscapture "github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/bonds/emails/mailgun"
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
	paymentscapture "github.com/molecule-dev/molecule/go/bonds/payments/capture"
	paymentsstripe "github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	permissionscustom "github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	pushcapture "github.com/molecule-dev/molecule/go/bonds/pushnotifications/capture"
	pushwebpush "github.com/molecule-dev/molecule/go/bonds/pushnotifications/webpush"
	queuememory "github.com/molecule-dev/molecule/go/bonds/queue/memory"
	queueredis "github.com/molecule-dev/molecule/go/bonds/queue/redis"
	reportdb "github.com/molecule-dev/molecule/go/bonds/reporting/database"
	"github.com/molecule-dev/molecule/go/bonds/search/meilisearch"
	searchpostgres "github.com/molecule-dev/molecule/go/bonds/search/postgres"
	searchsqlite "github.com/molecule-dev/molecule/go/bonds/search/sqlite"
	uploadsfs "github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	uploadss3 "github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pgvector"
	webhookhttp "github.com/molecule-dev/molecule/go/bonds/webhook/http"
	workflowdb "github.com/molecule-dev/molecule/go/bonds/workflow/database"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/analytics"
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
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/core/workflow"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/payment"
)

type chanAnalytics struct {
	events chan analytics.Event
}

func (a chanAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (a chanAnalytics) Page(context.Context, analytics.PageView) error { return nil }
func (a chanAnalytics) Track(_ context.Context, event analytics.Event) error {
	a.events <- event
	return nil
}

type syncLog struct {
	mu      sync.Mutex
	entries []struct {
		level   logger.Level
		message string
	}
}

func (l *syncLog) Log(_ context.Context, level logger.Level, message string, _ ...logger.Field) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.entries = append(l.entries, struct {
		level   logger.Level
		message string
	}{level: level, message: message})
}

func (l *syncLog) hasSubstr(sub string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, e := range l.entries {
		if strings.Contains(e.message, sub) {
			return true
		}
	}
	return false
}

// fakePostgresPool satisfies searchpostgres's transactionalPool without being *sqlite.Pool.
type fakePostgresPool struct {
	database.Pool
}

func (fakePostgresPool) WithinTransaction(context.Context, func(context.Context, database.Transaction) error) error {
	return nil
}

type fakePgliteMigrator struct {
	dirs   []string
	failOn string
}

func (f *fakePgliteMigrator) CreateMigrator(files fs.FS, directory string) func(context.Context) ([]pglite.MigrationResult, error) {
	return func(context.Context) ([]pglite.MigrationResult, error) {
		f.dirs = append(f.dirs, directory)
		if f.failOn != "" && directory == f.failOn {
			return nil, errors.New("simulated migration failure")
		}
		entries, err := fs.ReadDir(files, directory)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		var results []pglite.MigrationResult
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
				results = append(results, pglite.MigrationResult{
					Name:   directory + "/" + entry.Name(),
					Status: pglite.MigrationApplied,
				})
			}
		}
		return results, nil
	}
}

func generateTestVAPIDKeys(t *testing.T) (pub, priv string) {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
		base64.RawURLEncoding.EncodeToString(key.Bytes())
}

func TestNewStandardMailgunTelemetryRegistry(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"message":"rate limited"}`)
	}))
	defer server.Close()

	registry, err := defaultbonds.NewStandard(defaultbonds.StandardOptions{
		EnableMailgun: true,
		Env: map[string]string{
			"MAILGUN_DOMAIN":   "mg.example.test",
			"MAILGUN_API_HOST": server.URL,
		},
		SecretValues: map[string]string{
			"JWT_SECRET":      rand.Text() + rand.Text(),
			"MAILGUN_API_KEY": "key-test-telemetry",
		},
	})
	if err != nil {
		t.Fatalf("NewStandard with Mailgun failed: %v", err)
	}

	events := make(chan analytics.Event, 4)
	if err := analytics.SetProvider(registry, chanAnalytics{events: events}); err != nil {
		t.Fatal(err)
	}

	mailer, err := bond.Require[emails.Transport](registry, emails.Category)
	if err != nil {
		t.Fatal(err)
	}
	_, sendErr := mailer.SendMail(t.Context(), emails.Message{
		From:    mail.Address{Address: "noreply@mg.example.test"},
		To:      []mail.Address{{Address: "user@example.test"}},
		Subject: "Telemetry Check",
		Text:    "Body",
	})
	if sendErr == nil {
		t.Fatal("expected Mailgun HTTP 429 error")
	}

	select {
	case ev := <-events:
		want := analytics.Properties{"bond": "emails-mailgun", "operation": "send", "errorName": "MailgunHttp429"}
		if ev.Name != "bond.failure" || !reflect.DeepEqual(ev.Properties, want) {
			t.Fatalf("unexpected bond.failure event: got %+v want %+v", ev, want)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Mailgun bond.failure analytics event from NewStandard registry")
	}
}

func TestSetupDevFallbackSwitchingAndProductionStrictness(t *testing.T) {
	ctx := t.Context()

	t.Run("EmailsMailgun", func(t *testing.T) {
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)

		// Dev missing creds -> emails-capture.
		tr, err := defaultbonds.SetupEmailsMailgun(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := tr.(*emailscapture.Provider); !ok {
			t.Fatalf("expected capture provider in dev, got %T", tr)
		}
		if !log.hasSubstr("@molecule/api-emails-capture") {
			t.Fatal("expected dev fallback log for emails")
		}

		// Prod missing creds -> fails loudly instead of falling back.
		if _, err := defaultbonds.SetupEmailsMailgun(ctx, reg, map[string]string{"NODE_ENV": "production"}); err == nil {
			t.Fatal("production Mailgun without credentials should not silently fall back")
		}

		// Configured Mailgun wires registry for bond.failure analytics telemetry.
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer srv.Close()
		events := make(chan analytics.Event, 2)
		_ = analytics.SetProvider(reg, chanAnalytics{events: events})
		tr, err = defaultbonds.SetupEmailsMailgun(ctx, reg, map[string]string{
			"NODE_ENV":         "production",
			"MAILGUN_API_KEY":  "key-setup-mailgun",
			"MAILGUN_DOMAIN":   "mg.example.test",
			"MAILGUN_API_HOST": srv.URL,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := tr.(*mailgun.Provider); !ok {
			t.Fatalf("expected *mailgun.Provider, got %T", tr)
		}
		_, _ = tr.SendMail(ctx, emails.Message{
			From:    mail.Address{Address: "noreply@mg.example.test"},
			To:      []mail.Address{{Address: "u@example.test"}},
			Subject: "Test",
			Text:    "Hello",
		})
		select {
		case ev := <-events:
			if ev.Name != "bond.failure" || ev.Properties["bond"] != "emails-mailgun" || ev.Properties["errorName"] != "MailgunHttp500" {
				t.Fatalf("unexpected telemetry event: %+v", ev)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("SetupEmailsMailgun did not wire Registry for bond.failure telemetry")
		}
	})

	t.Run("SearchMeilisearch", func(t *testing.T) {
		pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "search-fallback.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pool.Close() })

		// Dev missing MEILISEARCH_URL with SQLite pool -> search-sqlite.
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)
		_ = bond.Replace[database.Pool](reg, database.Category, pool)

		p, err := defaultbonds.SetupSearchMeilisearch(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*searchsqlite.Provider); !ok || !search.HasProvider(reg) {
			t.Fatalf("expected *searchsqlite.Provider fallback for SQLite pool, got %T", p)
		}
		if !log.hasSubstr("@molecule/api-search-sqlite") {
			t.Fatal("expected sqlite search dev fallback log")
		}

		// Dev missing MEILISEARCH_URL with Postgres transactional pool -> search-postgres.
		pgReg := new(bond.Registry)
		pgLog := new(syncLog)
		_ = bond.Replace[logger.Logger](pgReg, logger.Category, pgLog)
		p, err = defaultbonds.SetupSearchMeilisearch(ctx, pgReg, map[string]string{"NODE_ENV": "development"}, defaultbonds.SearchMeilisearchOptions{
			Pool: fakePostgresPool{},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*searchpostgres.Provider); !ok {
			t.Fatalf("expected *searchpostgres.Provider fallback, got %T", p)
		}
		if !pgLog.hasSubstr("@molecule/api-search-postgres") {
			t.Fatal("expected postgres search dev fallback log")
		}

		// Prod missing MEILISEARCH_URL -> stays *meilisearch.Provider (no fallback).
		p, err = defaultbonds.SetupSearchMeilisearch(ctx, reg, map[string]string{"NODE_ENV": "production"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*meilisearch.Provider); !ok {
			t.Fatalf("production should wire *meilisearch.Provider without fallback, got %T", p)
		}

		// Dev WITH MEILISEARCH_URL -> *meilisearch.Provider.
		p, err = defaultbonds.SetupSearchMeilisearch(ctx, reg, map[string]string{
			"NODE_ENV":        "development",
			"MEILISEARCH_URL": "http://127.0.0.1:7700",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*meilisearch.Provider); !ok {
			t.Fatalf("configured MEILISEARCH_URL should wire *meilisearch.Provider, got %T", p)
		}
	})

	t.Run("UploadsS3", func(t *testing.T) {
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)
		uploadDir := filepath.Join(t.TempDir(), "uploads")

		// Dev missing AWS_* -> uploads-filesystem.
		p, err := defaultbonds.SetupUploadsS3(ctx, reg, map[string]string{
			"NODE_ENV":         "development",
			"FILE_UPLOAD_PATH": uploadDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		fsProvider, ok := p.(*uploadsfs.Provider)
		if !ok || !uploads.HasProvider(reg) {
			t.Fatalf("expected *uploadsfs.Provider in dev, got %T", p)
		}
		t.Cleanup(func() { _ = fsProvider.Close() })
		if !log.hasSubstr("@molecule/api-uploads-filesystem") {
			t.Fatal("expected filesystem uploads dev fallback log")
		}

		// Prod missing AWS_* -> fails (never silently falls back to filesystem).
		if _, err := defaultbonds.SetupUploadsS3(ctx, reg, map[string]string{"NODE_ENV": "production"}); err == nil {
			t.Fatal("production S3 without bucket/credentials should fail")
		}

		// Configured S3 against loopback stub server wires *uploadss3.Provider.
		s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer s3Srv.Close()
		p, err = defaultbonds.SetupUploadsS3(ctx, reg, map[string]string{
			"NODE_ENV":              "development",
			"AWS_ACCESS_KEY_ID":     "test-access",
			"AWS_SECRET_ACCESS_KEY": "test-secret",
			"AWS_S3_BUCKET":         "test-bucket",
			"AWS_REGION":            "us-east-1",
			"AWS_S3_ENDPOINT":       s3Srv.URL,
		}, defaultbonds.UploadsS3Options{S3: uploadss3.Config{PathStyle: true}})
		if err != nil {
			t.Fatalf("configured S3 setup failed: %v", err)
		}
		if _, ok := p.(*uploadss3.Provider); !ok {
			t.Fatalf("expected *uploadss3.Provider, got %T", p)
		}
	})

	t.Run("PushNotificationsWebPush", func(t *testing.T) {
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)

		// Dev missing VAPID_* -> push-capture.
		p, err := defaultbonds.SetupPushNotificationsWebPush(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*pushcapture.Provider); !ok || !pushnotifications.HasProvider(reg) {
			t.Fatalf("expected *pushcapture.Provider in dev, got %T", p)
		}
		if !log.hasSubstr("@molecule/api-push-capture") {
			t.Fatal("expected push capture dev fallback log")
		}

		// Prod missing VAPID_* -> wires *pushwebpush.Provider (no silent capture fallback).
		p, err = defaultbonds.SetupPushNotificationsWebPush(ctx, reg, map[string]string{"NODE_ENV": "production"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*pushwebpush.Provider); !ok {
			t.Fatalf("expected *pushwebpush.Provider in production, got %T", p)
		}

		// Dev WITH valid VAPID keys -> *pushwebpush.Provider.
		pub, priv := generateTestVAPIDKeys(t)
		p, err = defaultbonds.SetupPushNotificationsWebPush(ctx, reg, map[string]string{
			"NODE_ENV":          "development",
			"VAPID_PUBLIC_KEY":  pub,
			"VAPID_PRIVATE_KEY": priv,
			"VAPID_EMAIL":       "mailto:push@example.test",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*pushwebpush.Provider); !ok {
			t.Fatalf("expected *pushwebpush.Provider when VAPID keys set, got %T", p)
		}
	})

	t.Run("GeolocationMapboxAndGoogle", func(t *testing.T) {
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)

		// Mapbox dev fallback -> nominatim.
		p, err := defaultbonds.SetupGeolocationMapbox(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*geonominatim.Provider); !ok || !geolocation.New(reg).HasProvider() {
			t.Fatalf("expected *geonominatim.Provider in dev for Mapbox, got %T", p)
		}
		if !log.hasSubstr("MAPBOX_ACCESS_TOKEN") {
			t.Fatal("expected Mapbox dev fallback log")
		}
		// Mapbox prod -> stays *geomapbox.Provider.
		p, err = defaultbonds.SetupGeolocationMapbox(ctx, reg, map[string]string{"NODE_ENV": "production"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*geomapbox.Provider); !ok {
			t.Fatalf("expected *geomapbox.Provider in prod, got %T", p)
		}
		// Mapbox with token -> *geomapbox.Provider.
		p, err = defaultbonds.SetupGeolocationMapbox(ctx, reg, map[string]string{
			"NODE_ENV":            "development",
			"MAPBOX_ACCESS_TOKEN": "pk.test_token",
		})
		if err != nil || p == nil {
			t.Fatalf("configured Mapbox failed: %v", err)
		}
		if _, ok := p.(*geomapbox.Provider); !ok {
			t.Fatalf("expected *geomapbox.Provider when token set, got %T", p)
		}

		// Google dev fallback -> nominatim.
		p, err = defaultbonds.SetupGeolocationGoogle(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*geonominatim.Provider); !ok {
			t.Fatalf("expected *geonominatim.Provider in dev for Google, got %T", p)
		}
		if !log.hasSubstr("GOOGLE_MAPS_API_KEY") {
			t.Fatal("expected Google Maps dev fallback log")
		}
		// Google prod -> stays *geogoogle.Provider.
		p, err = defaultbonds.SetupGeolocationGoogle(ctx, reg, map[string]string{"NODE_ENV": "production"})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*geogoogle.Provider); !ok {
			t.Fatalf("expected *geogoogle.Provider in prod, got %T", p)
		}
		// Google with key -> *geogoogle.Provider.
		p, err = defaultbonds.SetupGeolocationGoogle(ctx, reg, map[string]string{
			"NODE_ENV":            "development",
			"GOOGLE_MAPS_API_KEY": "AIza-test",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := p.(*geogoogle.Provider); !ok {
			t.Fatalf("expected *geogoogle.Provider when key set, got %T", p)
		}
	})

	t.Run("CacheRedis", func(t *testing.T) {
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)

		// Dev missing REDIS_URL -> cache-memory.
		store, err := defaultbonds.SetupCacheRedis(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		mem, ok := store.(*cachememory.Provider)
		if !ok {
			t.Fatalf("expected *cachememory.Provider in dev, got %T", store)
		}
		t.Cleanup(func() { _ = mem.Close() })
		if !log.hasSubstr("@molecule/api-cache-memory") {
			t.Fatal("expected cache memory dev fallback log")
		}
		if err := cache.Set(ctx, reg, "k", "v", cache.Options{}); err != nil {
			t.Fatal(err)
		}
		if got, found, err := cache.Get[string](ctx, reg, "k"); err != nil || !found || got != "v" {
			t.Fatalf("cache memory roundtrip failed: %q %v %v", got, found, err)
		}

		// Prod missing REDIS_URL -> wires Redis cache (never memory fallback).
		prodStore, err := defaultbonds.SetupCacheRedis(ctx, reg, map[string]string{"NODE_ENV": "production"})
		if err != nil {
			t.Fatal(err)
		}
		if closer, ok := prodStore.(interface{ Close() error }); ok {
			t.Cleanup(func() { _ = closer.Close() })
		}
		if _, isMem := prodStore.(*cachememory.Provider); isMem {
			t.Fatal("production SetupCacheRedis fell back to memory cache")
		}
	})

	t.Run("QueueMemoryAndRedis", func(t *testing.T) {
		reg := new(bond.Registry)
		log := new(syncLog)
		_ = bond.Replace[logger.Logger](reg, logger.Category, log)

		// Direct SetupQueueMemory.
		memQ, err := defaultbonds.SetupQueueMemory(reg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = memQ.Close() })
		if _, err := queue.Send(ctx, reg, "jobs", queue.Message{Body: json.RawMessage(`{"ok":true}`)}); err != nil {
			t.Fatal(err)
		}

		// Dev missing REDIS_URL -> queue-memory fallback.
		q, err := defaultbonds.SetupQueueRedis(ctx, reg, map[string]string{"NODE_ENV": "development"})
		if err != nil {
			t.Fatal(err)
		}
		memFallback, ok := q.(*queuememory.Provider)
		if !ok {
			t.Fatalf("expected *queuememory.Provider in dev, got %T", q)
		}
		t.Cleanup(func() { _ = memFallback.Close() })
		if !log.hasSubstr("@molecule/api-queue-memory") {
			t.Fatal("expected queue memory dev fallback log")
		}

		// Prod missing REDIS_URL pointing at closed port -> fails loudly instead of falling back to memory.
		shortCtx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		if _, err := defaultbonds.SetupQueueRedis(shortCtx, reg, map[string]string{
			"NODE_ENV": "production",
		}, defaultbonds.QueueRedisOptions{
			Redis: queueredis.Config{URL: "redis://127.0.0.1:1"},
		}); err == nil {
			t.Fatal("production SetupQueueRedis should fail instead of falling back to memory")
		}
	})
}

func TestSetupRealtimeDeferAttachHooks(t *testing.T) {
	ctx := t.Context()

	cases := []struct {
		name  string
		path  string
		setup func(*bond.Registry) (io.Closer, defaulthttp.ServerCreatedHook, error)
	}{
		{
			name: "socketio",
			path: "/socket.io/",
			setup: func(r *bond.Registry) (io.Closer, defaulthttp.ServerCreatedHook, error) {
				return defaultbonds.SetupRealtimeSocketio(r)
			},
		},
		{
			name: "ws",
			path: "/ws",
			setup: func(r *bond.Registry) (io.Closer, defaulthttp.ServerCreatedHook, error) {
				return defaultbonds.SetupRealtimeWs(r)
			},
		},
		{
			name: "sse",
			path: "/sse",
			setup: func(r *bond.Registry) (io.Closer, defaulthttp.ServerCreatedHook, error) {
				return defaultbonds.SetupRealtimeSse(r)
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			registry, err := defaultbonds.NewStandard(defaultbonds.StandardOptions{
				SecretValues: map[string]string{"JWT_SECRET": rand.Text() + rand.Text()},
			})
			if err != nil {
				t.Fatal(err)
			}
			provider, hook, err := tc.setup(registry)
			if err != nil {
				t.Fatalf("setup %s failed: %v", tc.name, err)
			}
			t.Cleanup(func() { _ = provider.Close() })
			if hook == nil {
				t.Fatalf("setup %s returned nil ServerCreatedHook", tc.name)
			}
			if _, ok := bond.Get[realtime.Provider](registry, realtime.Category); !ok {
				t.Fatalf("setup %s did not bond realtime.Provider", tc.name)
			}
			if _, ok := bond.Get[realtime.HTTPAttacher](registry, realtime.Category); !ok {
				t.Fatalf("setup %s provider does not implement realtime.HTTPAttacher", tc.name)
			}
			// Attaching via hook AND defaulthttp.NewHTTPServer's automatic HTTPAttacher pass is idempotent.
			srv, err := defaulthttp.NewHTTPServer(ctx, "127.0.0.1:0", defaulthttp.Options{
				Registry: registry,
				Mount: func(_ context.Context, r chi.Router) error {
					r.Get("/ping", func(w http.ResponseWriter, _ *http.Request) {
						w.WriteHeader(http.StatusOK)
					})
					return nil
				},
			}, hook)
			if err != nil {
				t.Fatalf("NewHTTPServer with %s hook failed: %v", tc.name, err)
			}
			// Health route and API route remain intact alongside the attached realtime endpoint.
			rec := httptest.NewRecorder()
			srv.Handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("/health failed after attaching %s: %d", tc.name, rec.Code)
			}
			rec = httptest.NewRecorder()
			srv.Handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ping", nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("/api/ping failed after attaching %s: %d", tc.name, rec.Code)
			}
			// Request to the realtime transport path is handled by the transport, not 404 from API router.
			rec = httptest.NewRecorder()
			srv.Handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, tc.path, nil))
			if rec.Code == http.StatusNotFound {
				t.Fatalf("realtime path %s was not attached to HTTP server (got 404)", tc.path)
			}
		})
	}
}

func TestSetupOptionalPeerHelpersAIAndMigrators(t *testing.T) {
	ctx := t.Context()
	reg := new(bond.Registry)
	log := new(syncLog)
	_ = bond.Replace[logger.Logger](reg, logger.Category, log)

	pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "optional-peers.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	store := pool.(database.Stores).DataStore()
	_ = bond.Replace[database.Pool](reg, database.Category, pool)
	_ = bond.Replace[database.DataStore](reg, database.StoreCategory, store)

	// SetupConfigEnv (scoped & process).
	if err := defaultbonds.SetupConfigEnv(reg, map[string]string{"APP_ENV": "test"}); err != nil {
		t.Fatal(err)
	}
	cfgProvider, err := bond.Require[config.Provider](reg, config.Category)
	if err != nil {
		t.Fatal(err)
	}
	if v, ok := cfgProvider.Lookup("APP_ENV"); !ok || v != "test" {
		t.Fatalf("SetupConfigEnv scoped mismatch: %q %v", v, ok)
	}
	if err := defaultbonds.SetupConfigEnv(reg, nil); err != nil {
		t.Fatal(err)
	}

	// SetupSecretsEnv.
	if _, err := defaultbonds.SetupSecretsEnv(reg); err != nil {
		t.Fatal(err)
	}
	if _, ok := bond.Get[secrets.Provider](reg, secrets.Category); !ok {
		t.Fatal("SetupSecretsEnv did not bond secrets")
	}

	// SetupJwtJsonwebtoken.
	jwtSecret := []byte(strings.Repeat("j", 40))
	jwtProv, err := defaultbonds.SetupJwtJsonwebtoken(ctx, reg, jsonwebtoken.Config{
		Algorithm:  jwt.HS256,
		SigningKey: jwtSecret,
	})
	if err != nil {
		t.Fatal(err)
	}
	sessionProv, err := bond.Require[jwt.Provider](reg, jwt.Category)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	tok, err := sessionProv.Sign(jwt.Claims{UserID: "u-jwt", DeviceID: "d-jwt", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if claims, err := sessionProv.Verify(tok, now); err != nil || claims.UserID != "u-jwt" {
		t.Fatalf("SetupJwtJsonwebtoken session roundtrip failed: %+v %v", claims, err)
	}
	if claimsProv, ok := bond.Get[jwt.ClaimsProvider](reg, jwt.ClaimsCategory); !ok || claimsProv != jwtProv {
		t.Fatal("SetupJwtJsonwebtoken did not bond ClaimsCategory")
	}

	// Middleware, Password, TwoFactor, Payment Services.
	if err := defaultbonds.SetupMiddlewareBodyParserExpress(reg); err != nil {
		t.Fatal(err)
	}
	if err := defaultbonds.SetupMiddlewareCookieParserExpress(reg, httpmiddleware.CookieOptions{Secrets: []string{strings.Repeat("c", 32)}}); err != nil {
		t.Fatal(err)
	}
	if err := defaultbonds.SetupMiddlewareCorsExpress(reg, httpmiddleware.CORSOptions{Origins: []string{"https://app.example.test"}}); err != nil {
		t.Fatal(err)
	}
	if err := defaultbonds.SetupPasswordBcrypt(reg, map[string]string{"SALT_ROUNDS": "4"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := bond.Get[password.Provider](reg, password.Category); !ok {
		t.Fatal("SetupPasswordBcrypt did not bond password")
	}
	if err := defaultbonds.SetupTwoFactorOtplib(reg); err != nil {
		t.Fatal(err)
	}
	if _, ok := bond.Get[twofactor.Provider](reg, twofactor.Category); !ok {
		t.Fatal("SetupTwoFactorOtplib did not bond twofactor")
	}
	catalog, err := payment.NewCatalog()
	if err != nil {
		t.Fatal(err)
	}
	ledger, err := payment.NewLedger(store, pool, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := defaultbonds.SetupServicePayment(reg, catalog, ledger); err != nil {
		t.Fatal(err)
	}

	// Payments Stripe & Capture (both under named "stripe").
	if _, err := defaultbonds.SetupPaymentsStripe(reg, map[string]string{}); err == nil {
		t.Fatal("SetupPaymentsStripe without key should fail")
	}
	stripeProv, err := defaultbonds.SetupPaymentsStripe(reg, map[string]string{"STRIPE_SECRET_KEY": "sk_test_123"})
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := bond.GetNamed[*paymentsstripe.Provider](reg, payments.Category, "stripe"); !ok || got != stripeProv {
		t.Fatal("SetupPaymentsStripe did not register under named 'stripe'")
	}
	t.Setenv("NODE_ENV", "development")
	capPay, err := defaultbonds.SetupPaymentsCapture(reg)
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := bond.GetNamed[*paymentscapture.Provider](reg, payments.Category, "stripe"); !ok || got != capPay {
		t.Fatal("SetupPaymentsCapture did not register under named 'stripe'")
	}
	if _, err := defaultbonds.SetupPaymentsCapture(reg, paymentscapture.Config{Production: true}); err == nil {
		t.Fatal("SetupPaymentsCapture allowed production mode")
	}

	// ImageSharp (using a stub executable path so contract passes without ImageMagick on PATH),
	// PermissionsCustom, ReportingDatabase, CronNodeCron.
	fakeMagick := filepath.Join(t.TempDir(), "fake-magick")
	if err := os.WriteFile(fakeMagick, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if p, err := defaultbonds.SetupImageSharp(reg, sharp.Config{ImageMagickPath: fakeMagick}); err != nil || p == nil || !image.HasProvider(reg) {
		t.Fatalf("SetupImageSharp failed: %v", err)
	}
	if p, err := defaultbonds.SetupPermissionsCustom(reg, permissionscustom.Config{}); err != nil || p == nil || !permissions.HasProvider(reg) {
		t.Fatalf("SetupPermissionsCustom failed: %v", err)
	}
	if p, err := defaultbonds.SetupReportingDatabase(reg, reportdb.Config{AllowedTables: []string{"items"}}); err != nil || p == nil || !reporting.HasProvider(reg) {
		t.Fatalf("SetupReportingDatabase failed: %v", err)
	}
	cronProv, err := defaultbonds.SetupCronNodeCron(reg, croninprocess.Config{})
	if err != nil || !cron.HasProvider(reg) {
		t.Fatalf("SetupCronNodeCron failed: %v", err)
	}
	t.Cleanup(func() { _ = cronProv.Close(context.Background()) })

	// EncryptionAes.
	rawKey := make([]byte, 32)
	_, _ = rand.Read(rawKey)
	if _, err := defaultbonds.SetupEncryptionAes(reg, map[string]string{"ENCRYPTION_KEY": hex.EncodeToString(rawKey)}); err != nil {
		t.Fatal(err)
	}
	ct, err := encryption.Encrypt(reg, "secret-payload", "aad")
	if err != nil {
		t.Fatal(err)
	}
	if pt, err := encryption.Decrypt(reg, ct, "aad"); err != nil || pt != "secret-payload" {
		t.Fatalf("SetupEncryptionAes roundtrip failed: %q %v", pt, err)
	}
	if _, err := defaultbonds.SetupEncryptionAes(reg, map[string]string{}, encryptionaes.Config{}); err == nil {
		t.Fatal("SetupEncryptionAes with missing key should fail")
	}

	// ImportExportCsv, AuditDatabase, PdfPdfkit.
	if p, err := defaultbonds.SetupImportExportCsv(reg, importexportcsv.Config{}); err != nil || p == nil {
		t.Fatalf("SetupImportExportCsv failed: %v", err)
	}
	if _, ok := bond.Get[importexport.Provider](reg, importexport.Category); !ok {
		t.Fatal("SetupImportExportCsv did not bond import-export")
	}
	if p, err := defaultbonds.SetupAuditDatabase(reg, auditdb.Config{}); err != nil || p == nil {
		t.Fatalf("SetupAuditDatabase failed: %v", err)
	}
	if _, ok := bond.Get[audit.Provider](reg, audit.Category); !ok {
		t.Fatal("SetupAuditDatabase did not bond audit")
	}
	if p, err := defaultbonds.SetupPdfPdfkit(reg, pdfkit.Config{}); err != nil || p == nil || !pdf.HasProvider(reg) {
		t.Fatalf("SetupPdfPdfkit failed: %v", err)
	}
	if doc, err := pdf.FromHTML(ctx, reg, "<p>Hello</p>", nil); err != nil || len(doc) == 0 {
		t.Fatalf("SetupPdfPdfkit render failed: %v", err)
	}

	// ErrorTrackingSentry (no-op without DSN) & ErrorTrackingConsole.
	if p, err := defaultbonds.SetupErrorTrackingSentry(reg, map[string]string{"NODE_ENV": "development"}); err != nil || p == nil {
		t.Fatalf("SetupErrorTrackingSentry no-op failed: %v", err)
	}
	if p, ok := errortracking.GetProvider(reg); !ok {
		t.Fatal("SetupErrorTrackingSentry did not bond provider")
	} else if _, isSentry := p.(*errortrackingsentry.Provider); !isSentry {
		t.Fatalf("expected *sentry.Provider, got %T", p)
	}
	if p, err := defaultbonds.SetupErrorTrackingConsole(reg, nil); err != nil || p == nil {
		t.Fatalf("SetupErrorTrackingConsole failed: %v", err)
	}
	if p, ok := errortracking.GetProvider(reg); !ok {
		t.Fatal("SetupErrorTrackingConsole did not bond provider")
	} else {
		if _, isConsole := p.(*errortrackingconsole.Provider); !isConsole {
			t.Fatalf("expected *console.Provider, got %T", p)
		}
		p.CaptureMessage(ctx, "console-smoke", errortracking.Warning, errortracking.Context{})
		if !log.hasSubstr("error-tracking: message captured") {
			t.Fatal("SetupErrorTrackingConsole did not log via registry logger proxy")
		}
	}

	// WebhookHttp, WorkflowDatabase, HttpFetch, NotificationsWebhook.
	whProv, err := defaultbonds.SetupWebhookHttp(reg, webhookhttp.Config{})
	if err != nil || !webhook.HasProvider(reg) {
		t.Fatalf("SetupWebhookHttp failed: %v", err)
	}
	t.Cleanup(func() { whProv.Close() })

	if wfProv, err := defaultbonds.SetupWorkflowDatabase(ctx, reg, workflowdb.Config{}); err != nil || wfProv == nil || !workflow.HasProvider(reg) {
		t.Fatalf("SetupWorkflowDatabase failed: %v", err)
	}

	pingSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "pong")
	}))
	defer pingSrv.Close()
	if client, err := defaultbonds.SetupHttpFetch(reg, httpfetch.Config{}); err != nil || client == nil || !httpclient.HasClient(reg) {
		t.Fatalf("SetupHttpFetch failed: %v", err)
	}
	if resp, err := httpclient.Get(ctx, reg, httpclient.Request{URL: pingSrv.URL}); err != nil || string(resp.Body) != "pong" {
		t.Fatalf("SetupHttpFetch GET failed: %v %q", err, string(resp.Body))
	}

	if nw, err := defaultbonds.SetupNotificationsWebhook(reg, map[string]string{}); err != nil || nw == nil {
		t.Fatalf("SetupNotificationsWebhook unconfigured failed: %v", err)
	}
	if got, ok := notifications.GetProvider(reg, "webhook"); !ok {
		t.Fatal("SetupNotificationsWebhook did not register named 'webhook'")
	} else if _, ok := got.(*notificationswebhook.Provider); !ok {
		t.Fatalf("expected *notificationswebhook.Provider, got %T", got)
	}

	// AI setups: lazy boot without keys, named+default filling without overwriting existing default, NonProdDefaultModel.
	aiReg := new(bond.Registry)
	if err := aiReg.ExpectSingleton(ai.Category); err != nil {
		t.Fatal(err)
	}
	anth, err := defaultbonds.SetupAiAnthropic(aiReg, map[string]string{"NODE_ENV": "development"})
	if err != nil || anth.Name() != "anthropic" {
		t.Fatalf("lazy SetupAiAnthropic failed: %v", err)
	}
	if err := aiReg.Validate(); err != nil {
		t.Fatalf("SetupAiAnthropic did not satisfy default AI singleton for Validate(): %v", err)
	}
	if err := anth.Chat(ctx, ai.Chat{}, func(ai.Event) error { return nil }); err == nil {
		t.Fatal("lazy Anthropic Chat without API key should fail on first use")
	}
	oai, err := defaultbonds.SetupAiOpenai(aiReg, map[string]string{"NODE_ENV": "development"})
	if err != nil || oai.Name() != "openai" {
		t.Fatalf("lazy SetupAiOpenai failed: %v", err)
	}
	// Default stays "anthropic"; both named providers exist.
	if def, ok := ai.GetProvider(aiReg); !ok || def.Name() != "anthropic" {
		t.Fatalf("SetupAiOpenai overwrote existing default AI provider: %+v %v", def, ok)
	}
	if got, ok := ai.GetProviderByName(aiReg, "openai"); !ok || got.Name() != "openai" {
		t.Fatal("SetupAiOpenai did not register named 'openai'")
	}
	if err := oai.Chat(ctx, ai.Chat{}, func(ai.Event) error { return nil }); err == nil {
		t.Fatal("lazy OpenAI Chat without API key should fail on first use")
	}

	// Reverse order: SetupAiOpenai first fills the default slot (and works eagerly when API key is set).
	aiReg2 := new(bond.Registry)
	eagerOAI, err := defaultbonds.SetupAiOpenai(aiReg2, map[string]string{
		"NODE_ENV":       "development",
		"OPENAI_API_KEY": "sk-test-openai",
	}, opencompat.Config{})
	if err != nil {
		t.Fatalf("eager SetupAiOpenai failed: %v", err)
	}
	if _, ok := eagerOAI.(*opencompat.Provider); !ok {
		t.Fatalf("expected eager *opencompat.Provider, got %T", eagerOAI)
	}
	if def, ok := ai.GetProvider(aiReg2); !ok || def.Name() != "openai" {
		t.Fatal("SetupAiOpenai did not become default when none was bonded")
	}
	if _, err := defaultbonds.SetupAiAnthropic(aiReg2, map[string]string{
		"ANTHROPIC_API_KEY": "sk-ant-test",
	}, aianthropic.Config{}); err != nil {
		t.Fatalf("eager SetupAiAnthropic failed: %v", err)
	}

	// Embeddings OpenAI & Speech OpenAI (lazy and eager).
	if _, err := defaultbonds.SetupAiEmbeddingsOpenai(reg, map[string]string{"NODE_ENV": "development"}); err != nil || !embeddings.HasProvider(reg) {
		t.Fatalf("SetupAiEmbeddingsOpenai failed: %v", err)
	}
	lazySpeech, err := defaultbonds.SetupAiSpeechOpenai(reg, map[string]string{"NODE_ENV": "development"})
	if err != nil || !aispeech.HasProvider(reg) {
		t.Fatalf("lazy SetupAiSpeechOpenai failed: %v", err)
	}
	if _, err := lazySpeech.(aispeech.Synthesizer).Synthesize(ctx, aispeech.Synthesis{Input: "hi"}); err == nil {
		t.Fatal("lazy OpenAI speech without API key should fail on first use")
	}
	eagerSpeech, err := defaultbonds.SetupAiSpeechOpenai(reg, map[string]string{
		"NODE_ENV":       "development",
		"OPENAI_API_KEY": "sk-test-speech",
	}, aispeechopenai.Config{})
	if err != nil {
		t.Fatalf("eager SetupAiSpeechOpenai failed: %v", err)
	}
	if _, ok := eagerSpeech.(*aispeechopenai.Provider); !ok {
		t.Fatalf("expected *aispeechopenai.Provider, got %T", eagerSpeech)
	}

	// Pgvector & Postgres error guards on invalid config.
	if _, err := defaultbonds.SetupAiVectorStorePgvector(ctx, reg, map[string]string{}, pgvector.Config{}); err == nil {
		t.Fatal("SetupAiVectorStorePgvector without DATABASE_URL should fail")
	}
	if _, err := defaultbonds.SetupDatabasePostgresql(ctx, reg, postgresql.Config{URL: "not-a-url"}); err == nil {
		t.Fatal("SetupDatabasePostgresql with invalid URL should fail")
	}
	if err := defaultbonds.SetupDatabasePglitePool(reg, nil); err == nil {
		t.Fatal("SetupDatabasePglitePool with nil pool should fail")
	}

	// MediaStreamingHls (using a stub executable path so contract passes without ffmpeg on PATH).
	hlsDir := filepath.Join(t.TempDir(), "hls")
	fakeFFmpeg := filepath.Join(t.TempDir(), "fake-ffmpeg")
	if err := os.WriteFile(fakeFFmpeg, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	hlsProv, err := defaultbonds.SetupMediaStreamingHls(reg, mediastreaminghls.Config{
		FFmpegPath:     fakeFFmpeg,
		OutputBasePath: hlsDir,
	})
	if err != nil || hlsProv == nil || !mediastreaming.HasProvider(reg) {
		t.Fatalf("SetupMediaStreamingHls failed: %v", err)
	}
	t.Cleanup(func() { hlsProv.Close() })

	// CreateMigrator (SQLite MigrationProvider across migrations + __setup__ + missing extraDir).
	migFS := fstest.MapFS{
		"migrations/001_items.sql": &fstest.MapFile{Data: []byte(`CREATE TABLE items (id TEXT PRIMARY KEY);`)},
		"__setup__/002_extra.sql":  &fstest.MapFile{Data: []byte(`CREATE TABLE extra (id TEXT PRIMARY KEY);`)},
	}
	runMig := defaultbonds.CreateMigrator(pool.(database.MigrationProvider), migFS, "migrations", "__setup__", "missing_optional")
	if err := runMig(ctx); err != nil {
		t.Fatalf("CreateMigrator failed: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO items (id) VALUES ('i-1')`); err != nil {
		t.Fatalf("CreateMigrator did not apply migrations/: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO extra (id) VALUES ('e-1')`); err != nil {
		t.Fatalf("CreateMigrator did not apply __setup__/: %v", err)
	}

	// CreateMigratorPglite runs migrationsDir + extraDirs in order and treats missing dirs as empty.
	fakePglite := &fakePgliteMigrator{}
	runPglite := defaultbonds.CreateMigratorPglite(fakePglite, migFS, "migrations", "__setup__", "nonexistent")
	results, err := runPglite(ctx)
	if err != nil {
		t.Fatalf("CreateMigratorPglite failed: %v", err)
	}
	if wantDirs := []string{"migrations", "__setup__", "nonexistent"}; !reflect.DeepEqual(fakePglite.dirs, wantDirs) {
		t.Fatalf("CreateMigratorPglite dir order mismatch: got %v want %v", fakePglite.dirs, wantDirs)
	}
	if len(results) != 2 || results[0].Name != "migrations/001_items.sql" || results[1].Name != "__setup__/002_extra.sql" {
		t.Fatalf("CreateMigratorPglite results mismatch: %+v", results)
	}
	failPglite := &fakePgliteMigrator{failOn: "__setup__"}
	if _, err := defaultbonds.CreateMigratorPglite(failPglite, migFS, "migrations", "__setup__", "after")(ctx); err == nil {
		t.Fatal("CreateMigratorPglite did not propagate error")
	} else if len(failPglite.dirs) != 2 {
		t.Fatalf("CreateMigratorPglite did not stop after failing directory: %v", failPglite.dirs)
	}
}
