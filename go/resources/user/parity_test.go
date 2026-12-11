package user_test

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	cryptobcrypt "golang.org/x/crypto/bcrypt"

	"github.com/molecule-dev/molecule/go/bonds/jwt/hs256"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/bonds/password/scrypt"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/resources/device"
	"github.com/molecule-dev/molecule/go/resources/user"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ---------------------------------------------------------------------------
// Deterministic test doubles
// ---------------------------------------------------------------------------

type memStore struct {
	mu     sync.Mutex
	tables map[string][]database.Record

	onFindOne    func(table string, where []database.Condition) (database.Record, bool, error)
	onFindByID   func(table string, id any) (database.Record, bool, error)
	onCreate     func(table string, data database.Record) (database.Mutation, bool, error)
	onUpdateMany func(table string, where []database.Condition, data database.Record) (database.Mutation, bool, error)
}

func newMemStore() *memStore {
	return &memStore{tables: make(map[string][]database.Record)}
}

func (s *memStore) insert(table string, row database.Record) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tables[table] = append(s.tables[table], maps.Clone(row))
}

func (s *memStore) rows(table string) []database.Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]database.Record, len(s.tables[table]))
	for i, r := range s.tables[table] {
		out[i] = maps.Clone(r)
	}
	return out
}

func matchesConditions(row database.Record, where []database.Condition) bool {
	for _, c := range where {
		val := row[c.Field]
		switch c.Operator {
		case database.Equal:
			if val != c.Value {
				return false
			}
		case database.NotEqual:
			if val == c.Value {
				return false
			}
		case database.IsNull:
			if val != nil {
				return false
			}
		case database.IsNotNull:
			if val == nil {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func (s *memStore) FindByID(_ context.Context, table string, id any) (database.Record, error) {
	if s.onFindByID != nil {
		if row, handled, err := s.onFindByID(table, id); handled {
			return row, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, row := range s.tables[table] {
		if row["id"] == id {
			return maps.Clone(row), nil
		}
	}
	return nil, nil
}

func (s *memStore) FindOne(_ context.Context, table string, where []database.Condition) (database.Record, error) {
	if s.onFindOne != nil {
		if row, handled, err := s.onFindOne(table, where); handled {
			return row, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, row := range s.tables[table] {
		if matchesConditions(row, where) {
			return maps.Clone(row), nil
		}
	}
	return nil, nil
}

func (s *memStore) FindMany(_ context.Context, table string, opts database.FindOptions) ([]database.Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []database.Record
	for _, row := range s.tables[table] {
		if matchesConditions(row, opts.Where) {
			out = append(out, maps.Clone(row))
		}
	}
	return out, nil
}

func (s *memStore) Count(_ context.Context, table string, where []database.Condition) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var n int64
	for _, row := range s.tables[table] {
		if matchesConditions(row, where) {
			n++
		}
	}
	return n, nil
}

func (s *memStore) Create(_ context.Context, table string, data database.Record) (database.Mutation, error) {
	if s.onCreate != nil {
		if res, handled, err := s.onCreate(table, data); handled {
			return res, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	copyRow := maps.Clone(data)
	s.tables[table] = append(s.tables[table], copyRow)
	return database.Mutation{Data: maps.Clone(copyRow), Affected: 1}, nil
}

func (s *memStore) UpdateByID(_ context.Context, table string, id any, data database.Record) (database.Mutation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, row := range s.tables[table] {
		if row["id"] == id {
			maps.Copy(s.tables[table][i], data)
			return database.Mutation{Data: maps.Clone(s.tables[table][i]), Affected: 1}, nil
		}
	}
	return database.Mutation{}, nil
}

func (s *memStore) UpdateMany(_ context.Context, table string, where []database.Condition, data database.Record) (database.Mutation, error) {
	if s.onUpdateMany != nil {
		if res, handled, err := s.onUpdateMany(table, where, data); handled {
			return res, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var affected int64
	for i, row := range s.tables[table] {
		if matchesConditions(row, where) {
			maps.Copy(s.tables[table][i], data)
			affected++
		}
	}
	return database.Mutation{Affected: affected}, nil
}

func (s *memStore) DeleteByID(_ context.Context, table string, id any) (database.Mutation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, row := range s.tables[table] {
		if row["id"] == id {
			s.tables[table] = append(s.tables[table][:i], s.tables[table][i+1:]...)
			return database.Mutation{Affected: 1}, nil
		}
	}
	return database.Mutation{}, nil
}

func (s *memStore) DeleteMany(_ context.Context, table string, where []database.Condition) (database.Mutation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var kept []database.Record
	var affected int64
	for _, row := range s.tables[table] {
		if matchesConditions(row, where) {
			affected++
		} else {
			kept = append(kept, row)
		}
	}
	s.tables[table] = kept
	return database.Mutation{Affected: affected}, nil
}

type txMemStore struct {
	*memStore
}

func (s *txMemStore) WithinTransaction(ctx context.Context, fn func(context.Context, database.DataStore) error) error {
	return fn(ctx, s.memStore)
}

type stubPasswordProvider struct {
	hashFn    func(string) (string, error)
	compareFn func(string, string) (bool, error)
}

func (p stubPasswordProvider) Hash(plain string) (string, error) {
	if p.hashFn != nil {
		return p.hashFn(plain)
	}
	return "stub-hash:" + plain, nil
}

func (p stubPasswordProvider) Compare(plain, hash string) (bool, error) {
	if p.compareFn != nil {
		return p.compareFn(plain, hash)
	}
	return hash == "stub-hash:"+plain, nil
}

type policyPasswordProvider struct {
	stubPasswordProvider
	maxBytesFn func(hash string) int
}

func (p policyPasswordProvider) MaxPasswordBytes(hash string) int {
	if p.maxBytesFn != nil {
		return p.maxBytesFn(hash)
	}
	return 0
}

func (p policyPasswordProvider) DummyHash() string { return "stub-dummy-hash" }

var _ password.CredentialPolicy = policyPasswordProvider{}

type mapConfig map[string]string

func (m mapConfig) Lookup(key string) (string, bool) {
	v, ok := m[key]
	return v, ok
}

var _ config.Provider = mapConfig(nil)

// ---------------------------------------------------------------------------
// 1. Provisioning parity tests
// ---------------------------------------------------------------------------

func TestProvisionPropsFullContractAndConstraints(t *testing.T) {
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	store := newMemStore()

	res := user.CreateResource(user.ResourceOptions{
		OAuthServers: []string{"google", "github"},
		PlanKeys:     []string{"free", "pro"},
	})
	provisioner, err := user.NewProvisioner(store, stubPasswordProvider{}, res.ProvisionConfig(func() time.Time { return now }))
	if err != nil {
		t.Fatal(err)
	}

	// Disallowed OAuthServer rejected before any write.
	badOAuth := "myspace"
	uname := "alice"
	if out := provisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props: user.ProvisionProps{Username: &uname, OAuthServer: &badOAuth},
	}); out.Status != "failed" || out.Reason != "invalidProps" {
		t.Fatalf("expected invalidProps for disallowed oauthServer, got %+v", out)
	}
	if len(store.rows("users")) != 0 {
		t.Fatal("failed provision wrote a user row")
	}

	// Disallowed PlanKey rejected before any write.
	badPlan := "enterprise"
	if out := provisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props: user.ProvisionProps{Username: &uname, PlanKey: &badPlan},
	}); out.Status != "failed" || out.Reason != "invalidProps" {
		t.Fatalf("expected invalidProps for disallowed planKey, got %+v", out)
	}

	// Invalid PlanExpiresAt timestamp rejected.
	badExpiry := "not-a-timestamp"
	if out := provisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props: user.ProvisionProps{Username: &uname, PlanExpiresAt: &badExpiry},
	}); out.Status != "failed" || out.Reason != "invalidProps" {
		t.Fatalf("expected invalidProps for invalid planExpiresAt, got %+v", out)
	}

	// Full ProvisionProps with all fields + smuggled sensitive keys in Extra.
	email := "  Alice@Example.COM  "
	name := "Alice Example"
	bio := "Writes Go"
	avatar := "https://cdn.example.com/alice.png"
	emailVerified := true
	twoFactorEnabled := true
	oauthServer := "google"
	oauthID := "google-sub-42"
	planKey := "pro"
	planExpiresAt := "2027-01-01T00:00:00.000Z"
	planAutoRenews := true

	out := provisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props: user.ProvisionProps{
			Username:         &uname,
			Email:            &email,
			Name:             &name,
			EmailVerified:    &emailVerified,
			Bio:              &bio,
			Avatar:           &avatar,
			TwoFactorEnabled: &twoFactorEnabled,
			OAuthServer:      &oauthServer,
			OAuthID:          &oauthID,
			OAuthData:        map[string]any{"hd": "example.com"},
			PlanKey:          &planKey,
			PlanExpiresAt:    &planExpiresAt,
			PlanAutoRenews:   &planAutoRenews,
			Extra: map[string]any{
				"id":                     "smuggled-id",
				"passwordHash":           "smuggled-hash",
				"twoFactorSecret":        "smuggled-totp",
				"emailConfirmationToken": "smuggled-token",
			},
		},
	})
	if out.Status != "created" || out.Props == nil || out.HasPassword == nil || *out.HasPassword {
		t.Fatalf("expected created passwordless user with full props, got %+v", out)
	}
	if out.Props.Email == nil || *out.Props.Email != "alice@example.com" ||
		!out.Props.EmailVerified || !out.Props.TwoFactorEnabled ||
		out.Props.OAuthServer == nil || *out.Props.OAuthServer != "google" ||
		out.Props.PlanKey == nil || *out.Props.PlanKey != "pro" ||
		out.Props.PlanExpiresAt == nil || *out.Props.PlanExpiresAt != "2027-01-01T00:00:00.000Z" ||
		!out.Props.PlanAutoRenews {
		t.Fatalf("provisioned account props mismatch: %+v", out.Props)
	}

	stored := store.rows("users")
	if len(stored) != 1 {
		t.Fatalf("expected 1 stored user row, got %d", len(stored))
	}
	if stored[0]["id"] == "smuggled-id" {
		t.Fatal("Extra smuggled id overwrote generated UUID")
	}
	for _, secretCol := range []string{"passwordHash", "twoFactorSecret", "emailConfirmationToken"} {
		if _, leaked := stored[0][secretCol]; leaked {
			t.Fatalf("secret column %q was smuggled into users row", secretCol)
		}
	}
	if stored[0]["oauthId"] != "google-sub-42" {
		t.Fatalf("expected oauthId stored in users row, got %v", stored[0]["oauthId"])
	}
	if stored[0]["oauthData"] != `{"hd":"example.com"}` {
		t.Fatalf("expected oauthData JSON stored in users row, got %v", stored[0]["oauthData"])
	}

	// Custom schema transform + Extra preservation (when unconstrained).
	customStore := newMemStore()
	customProvisioner, err := user.NewProvisioner(customStore, nil, user.ProvisionConfig{
		Clock: func() time.Time { return now },
		Validate: func(rec database.Record) (database.Record, []validation.Issue) {
			cloned := maps.Clone(rec)
			if raw, ok := cloned["username"].(string); ok {
				cloned["username"] = strings.ToLower(raw)
			}
			return cloned, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	upper := "EDITOR"
	first := customProvisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props: user.ProvisionProps{Username: &upper, Extra: map[string]any{"timezone": "UTC", "passwordHash": "drop"}},
	})
	second := customProvisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props: user.ProvisionProps{Username: &upper},
	})
	if first.Status != "created" || second.Status != "existing" || second.ID != first.ID {
		t.Fatalf("schema transform did not deduplicate lookup: first=%+v second=%+v", first, second)
	}
	customRows := customStore.rows("users")
	if len(customRows) != 1 || customRows[0]["username"] != "editor" || customRows[0]["timezone"] != "UTC" {
		t.Fatalf("unexpected custom transformed row: %+v", customRows)
	}
	if _, leaked := customRows[0]["passwordHash"]; leaked {
		t.Fatal("Extra smuggled passwordHash even with custom Validate")
	}
}

func TestProvisionEmailValidationAndNormalizedCompletion(t *testing.T) {
	ctx := t.Context()
	store := newMemStore()
	provisioner, err := user.NewProvisioner(store, stubPasswordProvider{}, user.ProvisionConfig{})
	if err != nil {
		t.Fatal(err)
	}

	// Reject a.b@localhost (dot in local-part only, no dot in domain).
	for _, badEmail := range []string{"a.b@localhost", "not-an-email", "user@localhost", "a b@example.com"} {
		email := badEmail
		out := provisioner.ProvisionUser(ctx, user.ProvisionInput{Props: user.ProvisionProps{Email: &email}})
		if out.Status != "failed" || out.Reason != "invalidProps" || out.ErrorKey != "user.error.emailInvalid" {
			t.Fatalf("expected invalidProps/emailInvalid for %q, got %+v", badEmail, out)
		}
	}
	if len(store.rows("users")) != 0 {
		t.Fatal("invalid emails wrote user rows")
	}

	// Seed an unnormalized stored email and verify completeProvision compares normalized vs normalized.
	userID := "11111111-1111-4111-8111-111111111111"
	store.insert("users", database.Record{
		"id":       userID,
		"username": "legacy",
		"email":    "  Legacy.Owner@Example.COM  ",
	})
	store.insert("usersSecrets", database.Record{"id": userID, "passwordHash": nil})

	suppliedEmail := "legacy.owner@example.com"
	pw := "valid-passphrase-123"
	completed := provisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props:      user.ProvisionProps{Email: &suppliedEmail},
		Password:   &pw,
		CompleteID: userID,
	})
	if completed.Status != "completed" || completed.ID != userID || completed.HasPassword == nil || !*completed.HasPassword {
		t.Fatalf("normalized completion email failed to match unnormalized stored email: %+v", completed)
	}

	// Mismatched email still fails with completeIdentityMismatch.
	wrongEmail := "other@example.com"
	mismatch := provisioner.ProvisionUser(ctx, user.ProvisionInput{
		Props:      user.ProvisionProps{Email: &wrongEmail},
		CompleteID: userID,
	})
	if mismatch.Status != "failed" || mismatch.Reason != "completeIdentityMismatch" {
		t.Fatalf("expected completeIdentityMismatch, got %+v", mismatch)
	}
}

func TestProvisionCompleteUpdateManyErrorAndLookupFailedID(t *testing.T) {
	ctx := t.Context()
	userID := "22222222-2222-4222-8222-222222222222"
	uname := "repair-me"
	pw := "repair-passphrase-123"

	// 1. Non-transactional UpdateMany DB error must return failed/credentialsFailed (NEVER existing).
	for _, transactional := range []bool{false, true} {
		label := "nontransactional"
		if transactional {
			label = "transactional"
		}
		t.Run(label+"_updateMany_error", func(t *testing.T) {
			base := newMemStore()
			base.insert("users", database.Record{"id": userID, "username": uname})
			base.insert("usersSecrets", database.Record{"id": userID, "passwordHash": nil})
			base.onUpdateMany = func(table string, _ []database.Condition, _ database.Record) (database.Mutation, bool, error) {
				if table == "usersSecrets" {
					return database.Mutation{}, true, errors.New("disk full on secrets update")
				}
				return database.Mutation{}, false, nil
			}
			var store database.DataStore = base
			if transactional {
				store = &txMemStore{memStore: base}
			}
			p, err := user.NewProvisioner(store, stubPasswordProvider{}, user.ProvisionConfig{})
			if err != nil {
				t.Fatal(err)
			}
			res := p.ProvisionUser(ctx, user.ProvisionInput{
				Props:      user.ProvisionProps{Username: &uname},
				Password:   &pw,
				CompleteID: userID,
			})
			if res.Status != "failed" || res.Reason != "credentialsFailed" || res.ID != userID {
				t.Fatalf("UpdateMany DB error was masked or missing ID: got %+v", res)
			}
		})
	}

	// 2. CAS miss (UpdateMany returns Affected=0, err=nil) still reports existing (not failed).
	t.Run("cas_zero_affected_reports_existing", func(t *testing.T) {
		base := newMemStore()
		base.insert("users", database.Record{"id": userID, "username": uname})
		base.insert("usersSecrets", database.Record{"id": userID, "passwordHash": nil})
		base.onUpdateMany = func(table string, _ []database.Condition, _ database.Record) (database.Mutation, bool, error) {
			if table == "usersSecrets" {
				// Simulate concurrent writer installing a hash before our CAS ran.
				base.mu.Lock()
				base.tables["usersSecrets"][0]["passwordHash"] = "winner-hash"
				base.mu.Unlock()
				return database.Mutation{Affected: 0}, true, nil
			}
			return database.Mutation{}, false, nil
		}
		p, err := user.NewProvisioner(base, stubPasswordProvider{}, user.ProvisionConfig{})
		if err != nil {
			t.Fatal(err)
		}
		res := p.ProvisionUser(ctx, user.ProvisionInput{
			Props:      user.ProvisionProps{Username: &uname},
			Password:   &pw,
			CompleteID: userID,
		})
		if res.Status != "existing" || res.ID != userID || res.HasPassword == nil || !*res.HasPassword {
			t.Fatalf("expected existing/hasPassword=true after CAS miss, got %+v", res)
		}
	})

	// 3. lookupFailed includes user ID whenever known.
	t.Run("lookupFailed_includes_id_in_existing_secrets_read", func(t *testing.T) {
		base := newMemStore()
		base.insert("users", database.Record{"id": userID, "username": uname})
		base.onFindByID = func(table string, _ any) (database.Record, bool, error) {
			if table == "usersSecrets" {
				return nil, true, errors.New("secrets read failed")
			}
			return nil, false, nil
		}
		p, _ := user.NewProvisioner(base, stubPasswordProvider{}, user.ProvisionConfig{})
		res := p.ProvisionUser(ctx, user.ProvisionInput{Props: user.ProvisionProps{Username: &uname}})
		if res.Status != "failed" || res.Reason != "lookupFailed" || res.ID != userID {
			t.Fatalf("expected lookupFailed with ID=%q, got %+v", userID, res)
		}
	})

	t.Run("lookupFailed_includes_id_in_completeProvision_user_read", func(t *testing.T) {
		base := newMemStore()
		base.onFindByID = func(table string, _ any) (database.Record, bool, error) {
			if table == "users" {
				return nil, true, errors.New("users read failed")
			}
			return nil, false, nil
		}
		p, _ := user.NewProvisioner(base, stubPasswordProvider{}, user.ProvisionConfig{})
		res := p.ProvisionUser(ctx, user.ProvisionInput{Props: user.ProvisionProps{Username: &uname}, CompleteID: userID})
		if res.Status != "failed" || res.Reason != "lookupFailed" || res.ID != userID {
			t.Fatalf("expected lookupFailed with ID=%q, got %+v", userID, res)
		}
	})

	t.Run("lookupFailed_includes_id_in_completeProvision_secrets_read", func(t *testing.T) {
		base := newMemStore()
		base.insert("users", database.Record{"id": userID, "username": uname})
		base.onFindByID = func(table string, _ any) (database.Record, bool, error) {
			if table == "usersSecrets" {
				return nil, true, errors.New("secrets read failed")
			}
			return nil, false, nil
		}
		p, _ := user.NewProvisioner(base, stubPasswordProvider{}, user.ProvisionConfig{})
		res := p.ProvisionUser(ctx, user.ProvisionInput{Props: user.ProvisionProps{Username: &uname}, CompleteID: userID})
		if res.Status != "failed" || res.Reason != "lookupFailed" || res.ID != userID {
			t.Fatalf("expected lookupFailed with ID=%q, got %+v", userID, res)
		}
	})

	t.Run("lookupFailed_omits_id_when_unknown", func(t *testing.T) {
		base := newMemStore()
		base.onFindOne = func(string, []database.Condition) (database.Record, bool, error) {
			return nil, true, errors.New("db down")
		}
		p, _ := user.NewProvisioner(base, stubPasswordProvider{}, user.ProvisionConfig{})
		res := p.ProvisionUser(ctx, user.ProvisionInput{Props: user.ProvisionProps{Username: &uname}})
		if res.Status != "failed" || res.Reason != "lookupFailed" || res.ID != "" {
			t.Fatalf("expected lookupFailed with empty ID when unknown, got %+v", res)
		}
	})
}

func TestProvisionPasswordTooLongErrorMapping(t *testing.T) {
	ctx := t.Context()
	uname := "hash-error-user"
	pw := "normal-length-passphrase"

	cases := []struct {
		name       string
		hashErr    error
		wantReason string
		wantKey    string
	}{
		{
			name:       "ErrPasswordTooLong",
			hashErr:    user.ErrPasswordTooLong,
			wantReason: "invalidPassword",
			wantKey:    "user.error.passwordTooLong",
		},
		{
			name:       "bcrypt_ErrPasswordTooLong",
			hashErr:    cryptobcrypt.ErrPasswordTooLong,
			wantReason: "invalidPassword",
			wantKey:    "user.error.passwordTooLong",
		},
		{
			name:       "RangeError_struct",
			hashErr:    &user.RangeError{Message: "bcrypt passwords must be at most 72 UTF-8 bytes."},
			wantReason: "invalidPassword",
			wantKey:    "user.error.passwordTooLong",
		},
		{
			name:       "RangeError_message",
			hashErr:    errors.New("RangeError: bcrypt passwords must be at most 72 UTF-8 bytes."),
			wantReason: "invalidPassword",
			wantKey:    "user.error.passwordTooLong",
		},
		{
			name:       "cost_range_error_is_not_passwordTooLong",
			hashErr:    errors.New("RangeError: Explicit bcrypt cost must be an integer from 4 to 16."),
			wantReason: "credentialsFailed",
			wantKey:    "user.error.failedToHashPassword",
		},
		{
			name:       "generic_hasher_failure",
			hashErr:    errors.New("kms unreachable"),
			wantReason: "credentialsFailed",
			wantKey:    "user.error.failedToHashPassword",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := newMemStore()
			p, err := user.NewProvisioner(store, stubPasswordProvider{
				hashFn: func(string) (string, error) { return "", tc.hashErr },
			}, user.ProvisionConfig{})
			if err != nil {
				t.Fatal(err)
			}
			res := p.ProvisionUser(ctx, user.ProvisionInput{
				Props:    user.ProvisionProps{Username: &uname},
				Password: &pw,
			})
			if res.Status != "failed" || res.Reason != tc.wantReason || res.ErrorKey != tc.wantKey {
				t.Fatalf("got %+v, want status=failed reason=%q key=%q", res, tc.wantReason, tc.wantKey)
			}
			if len(store.rows("users")) != 0 || len(store.rows("usersSecrets")) != 0 {
				t.Fatal("failed hash wrote rows to datastore")
			}
		})
	}
}

// ---------------------------------------------------------------------------
// 2. PasswordTooLong & SignInInput parity tests
// ---------------------------------------------------------------------------

func TestPasswordTooLongRespectsCredentialPolicyAndBcrypt(t *testing.T) {
	// Bcrypt provider (value and pointer) enforces 72-byte UTF-8 limit.
	bcryptVal, err := bcrypt.New(4)
	if err != nil {
		t.Fatal(err)
	}
	bcryptPtr := &bcryptVal
	for _, provider := range []password.Provider{bcryptVal, bcryptPtr} {
		if user.PasswordTooLong(strings.Repeat("a", 72), provider, "") {
			t.Fatal("bcrypt rejected 72-byte password")
		}
		if !user.PasswordTooLong(strings.Repeat("a", 73), provider, "") {
			t.Fatal("bcrypt accepted 73-byte password")
		}
		// 25 x 3-byte UTF-8 runes = 75 bytes (> 72).
		if !user.PasswordTooLong(strings.Repeat("€", 25), provider, "") {
			t.Fatal("bcrypt accepted 75-byte multi-byte UTF-8 password")
		}
	}

	// Non-bcrypt provider without CredentialPolicy has NO hardcoded 72-byte fallback.
	customProvider := stubPasswordProvider{}
	for _, provider := range []password.Provider{customProvider, nil} {
		if user.PasswordTooLong(strings.Repeat("a", 73), provider, "") {
			t.Fatal("non-bcrypt provider was wrongly capped at 72 bytes")
		}
		if user.PasswordTooLong(strings.Repeat("a", 1024), provider, "") {
			t.Fatal("non-bcrypt provider rejected 1024-char password")
		}
		if !user.PasswordTooLong(strings.Repeat("a", 1025), provider, "") {
			t.Fatal("non-bcrypt provider accepted 1025-char password")
		}
	}

	// CredentialPolicy provider: honors explicit MaxPasswordBytes(hash), and 0 means no byte cap.
	scryptProvider := scrypt.Provider{}
	if user.PasswordTooLong(strings.Repeat("x", 100), scryptProvider, "") {
		t.Fatal("scrypt rejected 100-byte new password")
	}
	if !user.PasswordTooLong(strings.Repeat("x", 73), scryptProvider, "$2b$12$legacyhash") {
		t.Fatal("scrypt accepted >72 bytes against a legacy bcrypt hash")
	}
	if !user.PasswordTooLong(strings.Repeat("x", 1025), scryptProvider, "") {
		t.Fatal("scrypt accepted 1025-char password")
	}

	unlimitedBytesPolicy := policyPasswordProvider{maxBytesFn: func(string) int { return 0 }}
	if user.PasswordTooLong(strings.Repeat("x", 200), unlimitedBytesPolicy, "") {
		t.Fatal("CredentialPolicy returning 0 was wrongly capped at 72 bytes")
	}
	if !user.PasswordTooLong(strings.Repeat("x", 1025), unlimitedBytesPolicy, "") {
		t.Fatal("CredentialPolicy returning 0 ignored MaxPasswordCharacters")
	}

	strictPolicy := policyPasswordProvider{maxBytesFn: func(string) int { return 40 }}
	if user.PasswordTooLong(strings.Repeat("x", 40), strictPolicy, "") {
		t.Fatal("strict CredentialPolicy rejected 40-byte password")
	}
	if !user.PasswordTooLong(strings.Repeat("x", 41), strictPolicy, "") {
		t.Fatal("strict CredentialPolicy accepted 41-byte password")
	}
}

type recordingAccountService struct {
	lastSignIn user.SignInInput
}

func (r *recordingAccountService) CreateAccount(context.Context, http.ResponseWriter, user.CreateAccountInput) (user.AccountSession, error) {
	return user.AccountSession{Token: "created-token"}, nil
}
func (r *recordingAccountService) SignIn(_ context.Context, _ http.ResponseWriter, input user.SignInInput) (user.AccountSession, error) {
	r.lastSignIn = input
	if input.ResetToken != "" {
		return user.AccountSession{Token: "reset-token-accepted"}, nil
	}
	return user.AccountSession{Token: "password-token"}, nil
}
func (r *recordingAccountService) CheckPassword(context.Context, string, string) (bool, error) {
	return true, nil
}
func (r *recordingAccountService) IssueSession(context.Context, http.ResponseWriter, string, string) (user.AccountSession, error) {
	return user.AccountSession{Token: "issued-token"}, nil
}
func (r *recordingAccountService) ProvisionUser(context.Context, user.ProvisionInput) user.ProvisionResult {
	return user.ProvisionResult{Status: "created"}
}

func TestSignInInputResetTokenHandling(t *testing.T) {
	// JSON compatibility with go/app POST /users/log-in is preserved.
	var decoded user.SignInInput
	if err := json.Unmarshal([]byte(`{"username":"alice","password":"secret","passwordResetToken":"rt-1","deviceName":"Laptop","twoFactorToken":"123456"}`), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.ResetToken != "rt-1" || decoded.Username != "alice" || decoded.TOTP != "123456" {
		t.Fatalf("SignInInput JSON unmarshal lost fields: %+v", decoded)
	}

	stripped := decoded.WithoutResetToken()
	if stripped.ResetToken != "" || stripped.Username != "alice" || stripped.Password != "secret" || stripped.Device != "Laptop" || stripped.TOTP != "123456" {
		t.Fatalf("WithoutResetToken did not strip ResetToken cleanly: %+v", stripped)
	}
	if decoded.ResetToken != "rt-1" {
		t.Fatal("WithoutResetToken mutated original input")
	}

	// Programmatic user.SignIn strips ResetToken before delegating to AccountService.
	svc := &recordingAccountService{}
	session, err := user.SignIn(t.Context(), svc, nil, decoded)
	if err != nil || session.Token != "password-token" || svc.lastSignIn.ResetToken != "" {
		t.Fatalf("user.SignIn forwarded ResetToken: session=%+v recorded=%+v err=%v", session, svc.lastSignIn, err)
	}

	// Nil service returns structured AccountError.
	var acctErr *user.AccountError
	if _, err := user.SignIn(t.Context(), nil, nil, decoded); !errors.As(err, &acctErr) || acctErr.Reason != "unavailable" {
		t.Fatalf("expected unavailable AccountError for nil service, got %v", err)
	}
}

// ---------------------------------------------------------------------------
// 3. Auth cookies, auth scheme, DeviceCache, SetAuth, VerifyMiddleware
// ---------------------------------------------------------------------------

func TestAuthCookieAndSchemeHelpers(t *testing.T) {
	// Cookie names.
	if got := user.AuthCookieNameForEnv("production", "token"); got != "__Host-token" {
		t.Fatalf("production cookie name = %q, want __Host-token", got)
	}
	if got := user.AuthCookieNameForEnv("development", "token"); got != "token" {
		t.Fatalf("development cookie name = %q, want token", got)
	}

	// Cookie options matrix.
	prodOpts := user.AuthCookieOptionsForEnv("production", "")
	if !prodOpts.Secure || prodOpts.SameSite != http.SameSiteLaxMode || prodOpts.Partitioned || prodOpts.Path != "/" {
		t.Fatalf("unexpected production cookie options: %+v", prodOpts)
	}
	previewOpts := user.AuthCookieOptionsForEnv("development", "1")
	if !previewOpts.Secure || previewOpts.SameSite != http.SameSiteNoneMode || !previewOpts.Partitioned || previewOpts.Path != "/" {
		t.Fatalf("unexpected cross-site preview cookie options: %+v", previewOpts)
	}
	devOpts := user.AuthCookieOptionsForEnv("development", "")
	if devOpts.Secure || devOpts.SameSite != http.SameSiteLaxMode || devOpts.Partitioned || devOpts.Path != "/" {
		t.Fatalf("unexpected dev cookie options: %+v", devOpts)
	}

	// ReadAuthCookieForEnv rejects plain-name fallback in production (cookie-tossing protection).
	prodReq := httptest.NewRequest(http.MethodGet, "https://app.example.test/api/users/me", nil)
	prodReq.AddCookie(&http.Cookie{Name: "token", Value: "tossed-plain-token"})
	if val, ok := user.ReadAuthCookieForEnv(prodReq, "production", "token"); ok || val != "" {
		t.Fatalf("production accepted plain-name cookie fallback: %q", val)
	}
	prodReq.AddCookie(&http.Cookie{Name: "__Host-token", Value: "real-host-token"})
	if val, ok := user.ReadAuthCookieForEnv(prodReq, "production", "token"); !ok || val != "real-host-token" {
		t.Fatalf("production failed to read __Host-token: ok=%v val=%q", ok, val)
	}
	devReq := httptest.NewRequest(http.MethodGet, "http://localhost:3000/api/users/me", nil)
	devReq.AddCookie(&http.Cookie{Name: "token", Value: "dev-token"})
	if val, ok := user.ReadAuthCookieForEnv(devReq, "development", "token"); !ok || val != "dev-token" {
		t.Fatalf("development failed to read plain token: ok=%v val=%q", ok, val)
	}

	// ClearAuthCookies deletes header and expires cookies with matching attributes.
	rec := httptest.NewRecorder()
	rec.Header().Set("Authorization", "Bearer abc")
	user.ClearAuthCookies(rec, mapConfig{"NODE_ENV": "production"})
	if rec.Header().Get("Authorization") != "" {
		t.Fatal("ClearAuthCookies did not clear Authorization header")
	}
	cleared := map[string]*http.Cookie{}
	for _, c := range rec.Result().Cookies() {
		cleared[c.Name] = c
	}
	for _, name := range []string{"__Host-token", "__Host-sessionId", "token", "sessionId", "mol_auth"} {
		c, ok := cleared[name]
		if !ok || c.MaxAge >= 0 {
			t.Fatalf("ClearAuthCookies did not expire %q: %+v", name, c)
		}
	}

	// Auth scheme helpers.
	if got := user.GetConfiguredAuthSchemeFrom(mapConfig{"AUTH_SCHEME": "Token"}); got != "Token" {
		t.Fatalf("expected Token scheme, got %q", got)
	}
	if got := user.GetConfiguredAuthSchemeFrom(mapConfig{"AUTH_SCHEME": "bad scheme\r\n"}); got != user.DefaultAuthScheme {
		t.Fatalf("invalid AUTH_SCHEME did not fall back to Bearer: %q", got)
	}
	if !user.DefaultAllowCookieSession("Bearer") || user.DefaultAllowCookieSession("Token") || user.DefaultAllowCookieSession("ServiceKey") {
		t.Fatal("DefaultAllowCookieSession mismatch")
	}
	if tok, ok := user.ParseAuthorizationHeader("Token   my.jwt.value ", "Bearer"); !ok || tok != "my.jwt.value" {
		t.Fatalf("ParseAuthorizationHeader rejected Token scheme: ok=%v tok=%q", ok, tok)
	}
	if tok, ok := user.ParseAuthorizationHeader("ServiceKey secret-jwt", "ServiceKey"); !ok || tok != "secret-jwt" {
		t.Fatalf("ParseAuthorizationHeader rejected configured custom scheme: ok=%v tok=%q", ok, tok)
	}
	if _, ok := user.ParseAuthorizationHeader("ServiceKey secret-jwt", "Bearer"); ok {
		t.Fatal("ParseAuthorizationHeader accepted unconfigured custom scheme")
	}
}

type fakeDeviceService struct {
	mu          sync.Mutex
	active      map[string]bool
	existsCalls atomic.Int32
	existsErr   error
	lastSeen    []string
	listeners   []func(device.Revocation)
}

func (f *fakeDeviceService) Exists(_ context.Context, id string) (bool, error) {
	f.existsCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.existsErr != nil {
		return false, f.existsErr
	}
	return f.active[id], nil
}

func (f *fakeDeviceService) UpdateLastSeen(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastSeen = append(f.lastSeen, id)
	return nil
}

func (f *fakeDeviceService) OnRevoked(cb func(device.Revocation)) func() {
	f.mu.Lock()
	idx := len(f.listeners)
	f.listeners = append(f.listeners, cb)
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		f.listeners[idx] = nil
		f.mu.Unlock()
	}
}

func (f *fakeDeviceService) emitRevoked(ev device.Revocation) {
	f.mu.Lock()
	list := slices.Clone(f.listeners)
	f.mu.Unlock()
	for _, cb := range list {
		if cb != nil {
			cb(ev)
		}
	}
}

func TestDeviceCachePositiveTTLAndRevocation(t *testing.T) {
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	svc := &fakeDeviceService{active: map[string]bool{"d1": true, "d2": true}}
	cache := user.NewDeviceCache(10*time.Second, clock)
	defer cache.Close()

	// Positive lookup is cached within TTL.
	if !cache.IsActive(ctx, svc, "d1") || !cache.IsActive(ctx, svc, "d1") {
		t.Fatal("expected d1 active")
	}
	if svc.existsCalls.Load() != 1 {
		t.Fatalf("expected 1 Exists call with warm cache, got %d", svc.existsCalls.Load())
	}

	// Targeted revocation via OnRevoked evicts immediately.
	svc.mu.Lock()
	svc.active["d1"] = false
	svc.mu.Unlock()
	svc.emitRevoked(device.Revocation{DeviceID: "d1"})
	if cache.IsActive(ctx, svc, "d1") {
		t.Fatal("revoked device remained cached after OnRevoked")
	}
	// Negative result is NOT cached: a second check hits Exists again.
	callsBefore := svc.existsCalls.Load()
	if cache.IsActive(ctx, svc, "d1") {
		t.Fatal("revoked device reported active")
	}
	if svc.existsCalls.Load() != callsBefore+1 {
		t.Fatal("negative result was cached")
	}

	// Warm d2, then expire via TTL.
	if !cache.IsActive(ctx, svc, "d2") {
		t.Fatal("expected d2 active")
	}
	callsBefore = svc.existsCalls.Load()
	advance(11 * time.Second)
	if !cache.IsActive(ctx, svc, "d2") || svc.existsCalls.Load() != callsBefore+1 {
		t.Fatal("expired TTL entry did not re-query device store")
	}

	// Bulk revocation (DeviceID == "") clears all entries.
	svc.mu.Lock()
	svc.active["d2"] = false
	svc.mu.Unlock()
	svc.emitRevoked(device.Revocation{UserID: "u1"})
	if cache.IsActive(ctx, svc, "d2") {
		t.Fatal("bulk revocation did not clear cached device")
	}

	// Transient error fails open without caching.
	svc.mu.Lock()
	svc.existsErr = errors.New("transient db blip")
	svc.mu.Unlock()
	if !cache.IsActive(ctx, svc, "d2") {
		t.Fatal("transient Exists error did not fail open")
	}
	svc.mu.Lock()
	svc.existsErr = nil
	svc.mu.Unlock()
	if cache.IsActive(ctx, svc, "d2") {
		t.Fatal("transient error wrongly cached positive entry")
	}

	// Concurrent access is race-free.
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 20 {
				_ = cache.IsActive(ctx, svc, "d2")
				cache.Invalidate("d2")
			}
		})
	}
	wg.Wait()
}

func TestSetAuthAndVerifyMiddlewareContract(t *testing.T) {
	provider, err := hs256.New(strings.Repeat("s", 48))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 11, 14, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	// 1. SetAuth refuses missing userId or deviceId without writing headers/cookies.
	rec := httptest.NewRecorder()
	if _, err := user.SetAuth(rec, nil, user.SetAuthInput{DeviceID: "d1", Provider: provider, Clock: clock}); err == nil {
		t.Fatal("SetAuth accepted empty userId")
	}
	if _, err := user.SetAuth(rec, nil, user.SetAuthInput{UserID: "u1", Provider: provider, Clock: clock}); err == nil {
		t.Fatal("SetAuth accepted empty deviceId")
	}
	if rec.Header().Get("Authorization") != "" || len(rec.Result().Cookies()) != 0 {
		t.Fatal("failed SetAuth wrote headers or cookies")
	}

	// 2. SetAuth writes Bearer header + __Host- cookies in production, generates sessionId UUID, preserves OAuth claims.
	prodRec := httptest.NewRecorder()
	token, err := user.SetAuth(prodRec, nil, user.SetAuthInput{
		UserID:      "u1",
		DeviceID:    "d1",
		OAuthServer: "github",
		OAuthID:     "gh-1",
		Provider:    provider,
		Clock:       clock,
		Config:      mapConfig{"NODE_ENV": "production"},
	})
	if err != nil || token == "" {
		t.Fatalf("SetAuth failed: %v", err)
	}
	if got := prodRec.Header().Get("Authorization"); got != "Bearer "+token {
		t.Fatalf("unexpected Authorization header: %q", got)
	}
	cookies := map[string]*http.Cookie{}
	for _, c := range prodRec.Result().Cookies() {
		cookies[c.Name] = c
	}
	if cookies["__Host-token"] == nil || !cookies["__Host-token"].HttpOnly || !cookies["__Host-token"].Secure ||
		cookies["__Host-sessionId"] == nil || cookies["__Host-sessionId"].Value == "" ||
		cookies["mol_auth"] == nil || cookies["mol_auth"].HttpOnly || cookies["mol_auth"].Value != "1" {
		t.Fatalf("unexpected production session cookies: %+v", cookies)
	}
	claims, err := provider.Verify(token, now)
	if err != nil || claims.ID != cookies["__Host-sessionId"].Value || claims.OAuthServer != "github" || claims.OAuthID != "gh-1" {
		t.Fatalf("signed token did not carry generated session ID and OAuth claims: %+v err=%v", claims, err)
	}

	// 3. Token-only mount policy (AllowCookieSession=false) suppresses cookies in SetAuth and drops inherited cookie sessions.
	allowTrue, allowFalse := true, false
	devices := &fakeDeviceService{active: map[string]bool{"d-cookie": true, "d-header": true}}
	cookieToken, err := provider.Sign(jwt.Claims{ID: "s-cookie", UserID: "u-cookie", DeviceID: "d-cookie", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	headerToken, err := provider.Sign(jwt.Claims{ID: "s-header", UserID: "u-header", DeviceID: "d-header", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	revokedToken, err := provider.Sign(jwt.Claims{ID: "s-revoked", UserID: "u-revoked", DeviceID: "d-revoked", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}

	outer := user.VerifyMiddleware(user.VerifyMiddlewareOptions{
		Provider:           provider,
		Devices:            devices,
		Clock:              clock,
		Config:             mapConfig{"NODE_ENV": "test"},
		AllowCookieSession: &allowTrue,
	})
	inner := user.VerifyMiddleware(user.VerifyMiddlewareOptions{
		Provider:           provider,
		Devices:            devices,
		Clock:              clock,
		Config:             mapConfig{"NODE_ENV": "test"},
		Scheme:             "ServiceKey",
		AllowCookieSession: &allowFalse,
	})

	// 3a. Inherited cookie session is dropped when header has invalid signature or revoked device.
	for _, hdr := range []string{"ServiceKey invalid.jwt.sig", "ServiceKey " + revokedToken} {
		var sawSession bool
		var sawPolicy user.AuthPolicy
		req := httptest.NewRequest(http.MethodGet, "http://localhost/api/protected", nil)
		req.Header.Set("Authorization", hdr)
		req.AddCookie(&http.Cookie{Name: "token", Value: cookieToken})
		w := httptest.NewRecorder()
		outer(inner(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, sawSession = user.SessionFromContext(r.Context())
			sawPolicy, _ = user.AuthPolicyFromContext(r.Context())
			// SetAuth downstream of header-only mount must write header only, no cookies.
			_, _ = user.SetAuth(w, r, user.SetAuthInput{UserID: "u-new", DeviceID: "d-header", Provider: provider, Clock: clock, Config: mapConfig{"NODE_ENV": "test"}})
		}))).ServeHTTP(w, req)
		if sawSession {
			t.Fatalf("inherited cookie session survived header-only mount for header %q", hdr)
		}
		if sawPolicy.Scheme != "ServiceKey" || sawPolicy.AllowCookieSession {
			t.Fatalf("unexpected downstream AuthPolicy: %+v", sawPolicy)
		}
		if !strings.HasPrefix(w.Header().Get("Authorization"), "ServiceKey ") {
			t.Fatalf("SetAuth did not inherit mount scheme: %q", w.Header().Get("Authorization"))
		}
		if len(w.Result().Cookies()) != 0 {
			t.Fatalf("SetAuth wrote cookies on header-only mount: %+v", w.Result().Cookies())
		}
	}

	// 3b. Valid header replaces inherited cookie session and exposes raw AuthTokenFromContext.
	var gotSession user.AuthSession
	var gotRawToken string
	req := httptest.NewRequest(http.MethodGet, "http://localhost/api/me", nil)
	req.Header.Set("Authorization", "ServiceKey "+headerToken)
	req.AddCookie(&http.Cookie{Name: "token", Value: cookieToken})
	outer(inner(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		gotSession, _ = user.SessionFromContext(r.Context())
		gotRawToken, _ = user.AuthTokenFromContext(r.Context())
	}))).ServeHTTP(httptest.NewRecorder(), req)
	if gotSession.UserID != "u-header" || gotSession.Source != user.SessionHeader || gotRawToken != headerToken {
		t.Fatalf("valid header did not replace cookie session cleanly: session=%+v token=%q", gotSession, gotRawToken)
	}

	// 3c. Cookie-resolved session NEVER exposes raw token via AuthTokenFromContext.
	var cookieSession user.AuthSession
	var cookieRawToken string
	var hasRawToken bool
	cookieReq := httptest.NewRequest(http.MethodGet, "http://localhost/api/me", nil)
	cookieReq.AddCookie(&http.Cookie{Name: "token", Value: cookieToken})
	outer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		cookieSession, _ = user.SessionFromContext(r.Context())
		cookieRawToken, hasRawToken = user.AuthTokenFromContext(r.Context())
	})).ServeHTTP(httptest.NewRecorder(), cookieReq)
	if cookieSession.UserID != "u-cookie" || cookieSession.Source != user.SessionCookie || hasRawToken || cookieRawToken != "" {
		t.Fatalf("cookie session leaked raw token or wrong source: session=%+v raw=%q", cookieSession, cookieRawToken)
	}

	// 4. Cross-site cookie write CSRF protection.
	csrfMW := user.VerifyMiddleware(user.VerifyMiddlewareOptions{
		Provider:           provider,
		Devices:            devices,
		Clock:              clock,
		Config:             mapConfig{"NODE_ENV": "test", "APP_ORIGIN": "https://app.example.test"},
		TrustedOrigins:     []string{"https://extra.example.test"},
		AllowCookieSession: &allowTrue,
	})
	checkCSRF := func(method, secFetchSite, origin string) bool {
		r := httptest.NewRequest(method, "https://api.example.test/api/items", nil)
		r.AddCookie(&http.Cookie{Name: "token", Value: cookieToken})
		if secFetchSite != "" {
			r.Header.Set("Sec-Fetch-Site", secFetchSite)
		}
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		authed := false
		csrfMW(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			_, authed = user.SessionFromContext(r.Context())
		})).ServeHTTP(httptest.NewRecorder(), r)
		return authed
	}
	if checkCSRF(http.MethodPost, "cross-site", "https://evil.example.test") {
		t.Fatal("cross-site POST authenticated via cookie")
	}
	if checkCSRF(http.MethodDelete, "same-site", "https://tenant.example.test") {
		t.Fatal("untrusted same-site DELETE authenticated via cookie")
	}
	if !checkCSRF(http.MethodPost, "cross-site", "https://app.example.test") {
		t.Fatal("APP_ORIGIN cross-site POST was rejected")
	}
	if !checkCSRF(http.MethodPost, "cross-site", "https://extra.example.test") {
		t.Fatal("TrustedOrigins cross-site POST was rejected")
	}
	if !checkCSRF(http.MethodPost, "same-origin", "") {
		t.Fatal("same-origin POST was rejected")
	}
	if !checkCSRF(http.MethodGet, "cross-site", "https://evil.example.test") {
		t.Fatal("safe GET with cross-site cookie was rejected")
	}

	// 5. Auto-refresh reissues aging token, calls UpdateLastSeen, and respects ShouldRefreshSession (including panic fail-safe).
	agingToken, err := provider.Sign(jwt.Claims{
		ID:        "s-old",
		UserID:    "u-cookie",
		DeviceID:  "d-cookie",
		IssuedAt:  now.Add(-45 * time.Minute),
		ExpiresAt: now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	refreshMW := user.VerifyMiddleware(user.VerifyMiddlewareOptions{
		Provider:   provider,
		Devices:    devices,
		Clock:      clock,
		Config:     mapConfig{"NODE_ENV": "test"},
		RefreshAge: 30 * time.Minute,
	})
	refreshRec := httptest.NewRecorder()
	refreshReq := httptest.NewRequest(http.MethodGet, "http://localhost/api/me", nil)
	refreshReq.Header.Set("Authorization", "Bearer "+agingToken)
	refreshMW(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})).ServeHTTP(refreshRec, refreshReq)
	if !strings.HasPrefix(refreshRec.Header().Get("Authorization"), "Bearer ") || refreshRec.Header().Get("Authorization") == "Bearer "+agingToken {
		t.Fatalf("aging token was not refreshed: %q", refreshRec.Header().Get("Authorization"))
	}
	devices.mu.Lock()
	updatedLastSeen := slices.Contains(devices.lastSeen, "d-cookie")
	devices.mu.Unlock()
	if !updatedLastSeen {
		t.Fatal("auto-refresh did not call UpdateLastSeen")
	}

	// Panic in ShouldRefreshSession fails safe (no refresh header/cookie written, session still verified).
	panicRefreshMW := user.VerifyMiddleware(user.VerifyMiddlewareOptions{
		Provider:   provider,
		Devices:    devices,
		Clock:      clock,
		Config:     mapConfig{"NODE_ENV": "test"},
		RefreshAge: 30 * time.Minute,
		ShouldRefreshSession: func(user.AuthSession, *http.Request) bool {
			panic("boom")
		},
	})
	panicRec := httptest.NewRecorder()
	var panicUID string
	panicReq := httptest.NewRequest(http.MethodGet, "http://localhost/api/me", nil)
	panicReq.Header.Set("Authorization", "Bearer "+agingToken)
	panicRefreshMW(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		panicUID, _ = user.UserIDFromContext(r.Context())
	})).ServeHTTP(panicRec, panicReq)
	if panicUID != "u-cookie" || panicRec.Header().Get("Authorization") != "" {
		t.Fatalf("panicking ShouldRefreshSession did not fail safe: uid=%q auth=%q", panicUID, panicRec.Header().Get("Authorization"))
	}
}

// ---------------------------------------------------------------------------
// 4. Notify, SecretDefinitions, NormalizeEmail, StripSensitiveUserColumns,
//    IsNestedBody, CreateResource
// ---------------------------------------------------------------------------

type stubPushDevices struct {
	bindings []device.PushBinding
	err      error
}

func (s stubPushDevices) GetWithPushSubscription(context.Context, string) ([]device.PushBinding, error) {
	return s.bindings, s.err
}

type stubPushSender struct {
	mu       sync.Mutex
	sent     []string
	payloads []pushnotifications.Payload
	failFor  string
}

func (s *stubPushSender) Send(_ context.Context, sub pushnotifications.Subscription, payload pushnotifications.Payload, _ *pushnotifications.Options) (pushnotifications.Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sub.Endpoint == s.failFor {
		return pushnotifications.Result{}, errors.New("push upstream 500")
	}
	s.sent = append(s.sent, sub.Endpoint)
	s.payloads = append(s.payloads, payload)
	return pushnotifications.Result{StatusCode: 201}, nil
}

type captureLogger struct {
	mu      sync.Mutex
	entries []string
}

func (l *captureLogger) Log(_ context.Context, _ logger.Level, message string, _ ...logger.Field) {
	l.mu.Lock()
	l.entries = append(l.entries, message)
	l.mu.Unlock()
}

func TestNotifyUtilitiesSecretsAndCreateResource(t *testing.T) {
	ctx := t.Context()

	// 1. Notify: excludes current device, sends to remaining devices, continues after per-device error, no-ops when unbonded.
	user.Notify(ctx, nil, user.NotifyOptions{UserID: "u1", Title: "New Login", Body: "Test"})

	reg := new(bond.Registry)
	pushSpy := &stubPushSender{failFor: "https://push.example.test/fail"}
	logSpy := &captureLogger{}
	devicesStub := stubPushDevices{
		bindings: []device.PushBinding{
			{ID: "d-current", PushSubscription: json.RawMessage(`{"endpoint":"https://push.example.test/current","keys":{"p256dh":"k","auth":"a"}}`)},
			{ID: "d-fail", PushSubscription: json.RawMessage(`{"endpoint":"https://push.example.test/fail","keys":{"p256dh":"k","auth":"a"}}`)},
			{ID: "d-ok", PushSubscription: json.RawMessage(`{"endpoint":"https://push.example.test/ok","keys":{"p256dh":"k","auth":"a"}}`)},
		},
	}
	if err := bond.Register[pushnotifications.Sender](reg, pushnotifications.Category, pushSpy); err != nil {
		t.Fatal(err)
	}
	if err := bond.Register[user.PushDeviceLister](reg, device.Category, devicesStub); err != nil {
		t.Fatal(err)
	}
	if err := bond.Register[logger.Logger](reg, logger.Category, logSpy); err != nil {
		t.Fatal(err)
	}

	user.Notify(ctx, reg, user.NotifyOptions{
		UserID:   "u1",
		DeviceID: "d-current",
		Title:    "New Login",
		TitleKey: "user.notification.newLogin",
		Body:     "New login from Laptop.",
		BodyKey:  "user.notification.newLoginBody",
	})
	if len(pushSpy.sent) != 1 || pushSpy.sent[0] != "https://push.example.test/ok" {
		t.Fatalf("Notify did not exclude current device or continue past send error: %+v", pushSpy.sent)
	}
	if pushSpy.payloads[0].Title != "New Login" || pushSpy.payloads[0].Options == nil ||
		pushSpy.payloads[0].Options.Body != "New login from Laptop." ||
		pushSpy.payloads[0].Options.Data["titleKey"] != "user.notification.newLogin" ||
		pushSpy.payloads[0].Options.Data["bodyKey"] != "user.notification.newLoginBody" {
		t.Fatalf("unexpected Notify payload: %+v", pushSpy.payloads[0])
	}
	if len(logSpy.entries) == 0 {
		t.Fatal("expected Notify to log failed device push")
	}

	// 2. SecretDefinitions registers cleanly on *secrets.Service with JWT_PRIVATE_KEY & JWT_PUBLIC_KEY.
	defs := user.SecretDefinitions()
	if len(defs) != 2 || defs[0].Key != "JWT_PRIVATE_KEY" || defs[1].Key != "JWT_PUBLIC_KEY" {
		t.Fatalf("unexpected SecretDefinitions: %+v", defs)
	}
	for _, d := range defs {
		if d.Required == nil || !*d.Required || d.Description == "" {
			t.Fatalf("SecretDefinition missing required flag or description: %+v", d)
		}
	}
	secretSvc := secrets.New(new(bond.Registry))
	if err := secretSvc.Register(defs...); err != nil || len(secretSvc.Definitions(nil)) != 2 {
		t.Fatalf("SecretDefinitions failed to register: %v", err)
	}

	// 3. NormalizeEmail.
	if got := user.NormalizeEmail(" \t\ufeffFoo.Bar@Example.COM \n"); got != "foo.bar@example.com" {
		t.Fatalf("NormalizeEmail = %q", got)
	}
	if got := user.NormalizeEmail("   "); got != "" {
		t.Fatalf("NormalizeEmail blank = %q", got)
	}

	// 4. StripSensitiveUserColumns removes all 12 sensitive columns without mutating input.
	rawRow := database.Record{
		"id":                       "u1",
		"username":                 "ada",
		"email":                    "ada@example.com",
		"customSafeColumn":         "kept",
		"oauthData":                map[string]any{"accessToken": "secret"},
		"oauthId":                  "gh-1",
		"emailConfirmationToken":   "tok",
		"emailConfirmationTokenAt": "2026-01-01T00:00:00Z",
		"passwordResetToken":       "rt",
		"passwordResetTokenAt":     "2026-01-01T00:00:00Z",
		"passwordHash":             "$2b$12$...",
		"twoFactorSecret":          "totp",
		"pendingTwoFactorSecret":   "pending",
		"anonymousSecretHash":      "ash",
		"anonymousSecret":          "as",
		"stripeCustomerId":         "cus_123",
	}
	safeRow := user.StripSensitiveUserColumns(rawRow)
	if safeRow["username"] != "ada" || safeRow["customSafeColumn"] != "kept" {
		t.Fatalf("StripSensitiveUserColumns dropped safe fields: %+v", safeRow)
	}
	for _, col := range user.SensitiveUserColumns() {
		if _, exists := safeRow[col]; exists {
			t.Fatalf("StripSensitiveUserColumns failed to strip %q", col)
		}
	}
	if rawRow["passwordHash"] != "$2b$12$..." {
		t.Fatal("StripSensitiveUserColumns mutated the input map")
	}
	if user.StripSensitiveUserColumns[database.Record](nil) != nil {
		t.Fatal("StripSensitiveUserColumns(nil) did not return nil")
	}

	// 5. IsNestedBody.
	if !user.IsNestedBody(map[string]any{"user": map[string]any{"username": "a", "password": "b"}}) {
		t.Fatal("IsNestedBody missed map[string]any nested body")
	}
	if !user.IsNestedBody(database.Record{"user": database.Record{"password": ""}}) {
		t.Fatal("IsNestedBody missed database.Record nested body with empty password key")
	}
	if !user.IsNestedBody(json.RawMessage(`{"user":{"email":"a@b.com","password":"secret"}}`)) {
		t.Fatal("IsNestedBody missed json.RawMessage nested body")
	}
	for _, nonNested := range []any{
		nil,
		"not-an-object",
		[]any{"user"},
		map[string]any{"username": "a", "password": "b"},
		map[string]any{"user": map[string]any{"username": "a"}},
		json.RawMessage(`{"username":"a","password":"b"}`),
		json.RawMessage(`{"user":["password"]}`),
	} {
		if user.IsNestedBody(nonNested) {
			t.Fatalf("IsNestedBody falsely matched %#v", nonNested)
		}
	}

	// 6. CreateResource & DefaultResource.
	defRes := user.DefaultResource()
	if defRes.Name != "User" || defRes.TableName != "users" || defRes.Validate == nil {
		t.Fatalf("unexpected DefaultResource: %+v", defRes)
	}
	constrained := user.CreateResource(user.ResourceOptions{
		OAuthServers: []string{"google"},
		PlanKeys:     []string{"free", "pro"},
	})
	validBase := database.Record{
		"id":           "33333333-3333-4333-8333-333333333333",
		"createdAt":    "2026-12-11T12:00:00.000Z",
		"updatedAt":    "2026-12-11T12:00:00.000Z",
		"username":     "ada",
		"email":        "ada@example.com",
		"oauthServer":  "google",
		"planKey":      "pro",
		"passwordHash": "must-be-stripped",
	}
	validated, issues := constrained.Validate(validBase)
	if len(issues) != 0 {
		t.Fatalf("valid user record failed validation: %+v", issues)
	}
	if _, leaked := validated["passwordHash"]; leaked {
		t.Fatal("CreateResource validator did not strip unknown/secret field")
	}
	badRecord := maps.Clone(validBase)
	badRecord["oauthServer"] = "twitter"
	badRecord["planKey"] = "enterprise"
	badRecord["email"] = "a.b@localhost"
	if _, issues := constrained.Validate(badRecord); len(issues) != 3 {
		t.Fatalf("expected 3 validation issues (email, oauthServer, planKey), got %+v", issues)
	}
}
