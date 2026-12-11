package gdpr_test

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/compliance/gdpr"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/compliance"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestGDPRSQLiteLive(t *testing.T) {
	database, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-gdpr.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite")
	}
	verifyErasure(t, database)
}

func TestGDPRPostgreSQLLive(t *testing.T) {
	database, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL")
	}
	verifyErasure(t, database)
}

func verifyErasure(t *testing.T, db database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = db.Close() })
	ctx := t.Context()
	if _, err := db.Exec(ctx, `CREATE TABLE go_privacy_data (subject TEXT NOT NULL, category TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (subject, category))`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO go_privacy_data (subject, category, data) VALUES
		('go-subject', 'profile', 'go-profile'), ('go-subject', 'billing', 'go-invoice'),
		('go-subject', 'content', 'go-content'), ('go-other', 'profile', 'go-other-profile')`); err != nil {
		t.Fatal(err)
	}
	collector := func(category compliance.DataCategory, deleteCapable bool) gdpr.DataCollector {
		source := gdpr.DataCollector{Category: category, Collect: func(ctx context.Context, userID string) (any, error) {
			value, err := db.Query(ctx, `SELECT data FROM go_privacy_data WHERE subject=$1 AND category=$2`, userID, string(category))
			if len(value.Values) == 0 || err != nil {
				return nil, err
			}
			return value.Values[0][0], nil
		}}
		if deleteCapable {
			source.Delete = func(ctx context.Context, userID string) error {
				_, err := db.Exec(ctx, `DELETE FROM go_privacy_data WHERE subject=$1 AND category=$2`, userID, string(category))
				return err
			}
		}
		return source
	}
	provider, err := gdpr.New(gdpr.Config{DefaultLegalBasis: compliance.Contract,
		Categories:     []compliance.DataCategory{compliance.Profile, compliance.Billing, compliance.Content},
		DataCollectors: []gdpr.DataCollector{collector(compliance.Profile, true), collector(compliance.Billing, true), collector(compliance.Content, false)}})
	if err != nil {
		t.Fatal(err)
	}
	var registry bond.Registry
	if _, err := compliance.GetConsent(ctx, &registry, "go-subject"); !errors.Is(err, compliance.ErrUnbonded) {
		t.Fatalf("unbonded consent lookup = %v", err)
	}
	if err := compliance.SetProvider(&registry, provider); err != nil || !compliance.HasProvider(&registry) {
		t.Fatalf("bond GDPR provider: %v", err)
	}
	for _, entry := range []compliance.ConsentUpdate{
		{Purpose: "go-newsletter", Granted: true}, {Purpose: "go-fiscal-record", Granted: true, LegalBasis: compliance.LegalObligation},
	} {
		if err := compliance.SetConsent(ctx, &registry, "go-subject", entry); err != nil {
			t.Fatal(err)
		}
	}
	result, err := compliance.ExportUserData(ctx, &registry, "go-subject", compliance.CSV)
	if err != nil || result.Format != compliance.CSV || result.Data["profile"] != "go-profile" || result.Data["billing"] != "go-invoice" || result.Data["content"] != "go-content" {
		t.Fatalf("subject-scoped export = %+v, %v", result, err)
	}
	data, ok := result.Data["consents"].([]compliance.ConsentEntry)
	if !ok || len(data) != 2 {
		t.Fatal("export omitted consent records")
	}
	data[0].Purpose = "go-local-copy"
	if _, err := compliance.DeleteUserData(ctx, &registry, "go-subject", compliance.DeletionOptions{
		Categories: []compliance.DataCategory{compliance.Profile, compliance.Profile},
	}); !errors.Is(err, gdpr.ErrInput) {
		t.Fatalf("duplicate erasure selection = %v", err)
	}
	removed, err := compliance.DeleteUserData(ctx, &registry, "go-subject", compliance.DeletionOptions{})
	if err != nil || removed.Status != compliance.Partial || !slices.Equal(removed.DeletedCategories, []compliance.DataCategory{compliance.Profile}) ||
		!slices.Equal(removed.RetainedCategories, []compliance.DataCategory{compliance.Billing}) || removed.CompletedAt == nil || removed.CompletedAt.Before(removed.RequestedAt) {
		t.Fatalf("partial GDPR erasure result = %+v, %v", removed, err)
	}
	consent, err := compliance.GetConsent(ctx, &registry, "go-subject")
	if err != nil || len(consent.Consents) != 1 || consent.Consents[0].Purpose != "go-fiscal-record" {
		t.Fatalf("legal-basis consent retention = %+v, %v", consent, err)
	}
	exported, err := compliance.ExportUserData(ctx, &registry, "go-subject", "")
	if err != nil || exported.Format != compliance.JSON || exported.Data["profile"] != nil || exported.Data["billing"] != "go-invoice" || exported.Data["content"] != "go-content" {
		t.Fatalf("persisted erasure = %+v, %v", exported, err)
	}
	other, err := compliance.ExportUserData(ctx, &registry, "go-other", "")
	if err != nil || other.Data["profile"] != "go-other-profile" {
		t.Fatalf("another subject changed = %+v, %v", other, err)
	}
	retain := false
	removed, err = compliance.DeleteUserData(ctx, &registry, "go-subject", compliance.DeletionOptions{
		Categories: []compliance.DataCategory{compliance.Billing}, RetainLegalObligations: &retain,
	})
	if err != nil || removed.Status != compliance.Completed || !slices.Equal(removed.DeletedCategories, []compliance.DataCategory{compliance.Billing}) {
		t.Fatalf("explicit legal-retention override = %+v, %v", removed, err)
	}
	log, err := compliance.GetDataProcessingLog(ctx, &registry, "go-subject")
	if err != nil || len(log) != 6 || log[3].Activity != "data_deletion" || log[3].LegalBasis != compliance.Contract ||
		log[3].ID == "" || log[3].ID == log[5].ID {
		t.Fatalf("subject processing log = %+v, %v", log, err)
	}
}

func TestGDPRConsentConcurrencyAndCollectorFailure(t *testing.T) {
	ctx := t.Context()
	failure := errors.New("go-private-collector-error")
	retry := false
	p, err := gdpr.New(gdpr.Config{Categories: []compliance.DataCategory{compliance.Profile, compliance.Authentication},
		DataCollectors: []gdpr.DataCollector{{Category: compliance.Profile,
			Collect: func(context.Context, string) (any, error) { return nil, nil },
			Delete: func(context.Context, string) error {
				if !retry {
					return failure
				}
				return nil
			}}}})
	if err != nil {
		t.Fatal(err)
	}
	var workers sync.WaitGroup
	for n := range 20 {
		workers.Go(func() {
			if err := p.SetConsent(ctx, "go-exclusive", compliance.ConsentUpdate{Purpose: fmt.Sprintf("go-purpose-%d", n), Granted: true}); err != nil {
				t.Error(err)
			}
		})
	}
	workers.Wait()
	if consent, err := p.GetConsent(ctx, "go-exclusive"); err != nil || len(consent.Consents) != 20 {
		t.Fatalf("concurrent consent count = %d, %v", len(consent.Consents), err)
	}
	result, err := p.DeleteUserData(ctx, "go-exclusive", compliance.DeletionOptions{})
	if !errors.Is(err, failure) || strings.Contains(err.Error(), failure.Error()) || result.Status != "" {
		t.Fatalf("collector failure was not safely propagated: %+v, %v", result, err)
	}
	retry = true
	result, err = p.DeleteUserData(ctx, "go-exclusive", compliance.DeletionOptions{})
	if err != nil || result.Status != compliance.Partial || len(result.DeletedCategories) != 1 {
		t.Fatalf("retry with a missing collector = %+v, %v", result, err)
	}
	result, err = p.DeleteUserData(ctx, "go-exclusive", compliance.DeletionOptions{Categories: []compliance.DataCategory{compliance.Authentication}})
	if err != nil || result.Status != compliance.Failed || result.CompletedAt != nil || len(result.DeletedCategories) != 0 {
		t.Fatalf("missing collector = %+v, %v", result, err)
	}
	if consent, err := p.GetConsent(ctx, "go-exclusive"); err != nil || len(consent.Consents) != 0 {
		t.Fatalf("consent after successful erasure = %+v, %v", consent, err)
	}
}
