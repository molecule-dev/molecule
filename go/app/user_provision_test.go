package app

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

func TestSQLiteUserProvisioning(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-user-provision.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite")
	}
	userProvisioning(t, pool)
}

func TestPostgreSQLUserProvisioning(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL")
	}
	userProvisioning(t, pool)
}

type refuseCredentialStore struct{ database.DataStore }

func (s refuseCredentialStore) Create(ctx context.Context, table string, row database.Record) (database.Mutation, error) {
	if table == "usersSecrets" {
		return database.Mutation{}, errors.New("fixture refused credentials")
	}
	return s.DataStore.Create(ctx, table, row)
}

type refuseCredentialTransaction struct {
	database.TransactionalDataStore
}

func (s refuseCredentialTransaction) WithinTransaction(ctx context.Context, fn func(context.Context, database.DataStore) error) error {
	return s.TransactionalDataStore.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		return fn(ctx, refuseCredentialStore{DataStore: tx})
	})
}

func userProvisioning(t *testing.T, pool database.Pool) {
	t.Helper()
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}})
	accounts := fixture.runtime.Accounts()
	dataStore, found := bond.Get[database.TransactionalDataStore](fixture.runtime.Registry(), database.StoreCategory)
	if !found {
		t.Fatal("application data store was not configured")
	}
	username, email, password := "go-provision", "GO-PROVISION@EXAMPLE.INVALID", "go-provision-fixture-passphrase"
	input := userresource.ProvisionInput{Props: userresource.ProvisionProps{Username: &username, Email: &email}}
	if result := accounts.ProvisionUser(t.Context(), userresource.ProvisionInput{}); result.Reason != "identityRequired" {
		t.Fatal("provisioning accepted an account without an identity")
	}
	result := accounts.ProvisionUser(t.Context(), input)
	if result.Status != "created" || result.Props == nil || result.Props.Email == nil || *result.Props.Email != "go-provision@example.invalid" ||
		result.HasPassword == nil || *result.HasPassword || !isID(result.ID) {
		t.Fatal("provisioning did not create a normalized passwordless account")
	}
	userID := result.ID
	input.Password = &password
	if result = accounts.ProvisionUser(t.Context(), input); result.Status != "existing" || result.HasPassword == nil || *result.HasPassword || result.ID != userID {
		t.Fatal("repeated provisioning wrote credentials to an existing account")
	}
	input.CompleteID = userID
	if result = accounts.ProvisionUser(t.Context(), input); result.Status != "completed" || result.HasPassword == nil || !*result.HasPassword {
		t.Fatal("explicit completion could not fill the hashless credentials")
	}
	if result = accounts.ProvisionUser(t.Context(), input); result.Status != "existing" || result.HasPassword == nil || !*result.HasPassword {
		t.Fatal("repeated completion did not recognize existing credentials")
	}
	if session, err := accounts.SignIn(t.Context(), nil, userresource.SignInInput{Username: username, Password: password}); err != nil || session.User.ID != userID {
		t.Fatal("completed credentials did not authenticate the original account")
	}
	otherName := "go-completion-mismatch"
	input.Props.Username = &otherName
	if result = accounts.ProvisionUser(t.Context(), input); result.Reason != "completeIdentityMismatch" {
		t.Fatal("mismatched completion identity was accepted")
	}
	if _, err := pool.Exec(t.Context(), `UPDATE "users" SET "oauthServer" = $1 WHERE "id" = $2`, "go-oauth", userID); err != nil {
		t.Fatal("unable to seed the OAuth-linked fixture")
	}
	input.Props.Username = &username
	if result = accounts.ProvisionUser(t.Context(), input); result.Reason != "completeNotOwned" {
		t.Fatal("programmatic completion accepted an OAuth-linked account")
	}
	transactional, err := userresource.NewProvisioner(refuseCredentialTransaction{TransactionalDataStore: dataStore}, nil, userresource.ProvisionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	input = userresource.ProvisionInput{Props: userresource.ProvisionProps{Username: &otherName}}
	if result = transactional.ProvisionUser(t.Context(), input); result.Status != "failed" || result.Reason != "credentialsFailed" || result.ID != "" {
		t.Fatal("transactional failure exposed an account outside the rollback")
	}
	if row, err := dataStore.FindOne(t.Context(), "users", []database.Condition{{Field: "username", Operator: database.Equal, Value: otherName}}); err != nil || row != nil {
		t.Fatal("transaction did not roll back the user row")
	}
	nontransactional, err := userresource.NewProvisioner(refuseCredentialStore{DataStore: dataStore}, nil, userresource.ProvisionConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if result = nontransactional.ProvisionUser(t.Context(), input); result.Status != "partial" || result.Recovery == nil || result.Recovery.ID != result.ID || !isID(result.ID) {
		t.Fatal("nontransactional failure lost its recoverable user identity")
	}
	input.CompleteID, input.Password = result.ID, &password
	if result = accounts.ProvisionUser(t.Context(), input); result.Status != "completed" || result.HasPassword == nil || !*result.HasPassword {
		t.Fatal("the partial account could not be repaired by its exact ID")
	}
	concurrentIdentity := "go-concurrent-completion"
	concurrent := userresource.ProvisionInput{Props: userresource.ProvisionProps{Username: &concurrentIdentity}}
	if result = accounts.ProvisionUser(t.Context(), concurrent); result.Status != "created" {
		t.Fatal("could not create the concurrent completion fixture")
	}
	concurrent.CompleteID = result.ID
	passwords := []string{"go-racing-first", "go-racing-second"}
	responses := make(chan userresource.ProvisionResult, len(passwords))
	for _, value := range passwords {
		go func(value string) {
			attempt := concurrent
			attempt.Password = &value
			responses <- accounts.ProvisionUser(t.Context(), attempt)
		}(value)
	}
	counts := map[string]int{}
	for range passwords {
		counts[(<-responses).Status]++
	}
	if counts["completed"] != 1 || counts["existing"] != 1 {
		t.Fatal("concurrent completion did not install exactly one credential")
	}
	var valid int
	for _, value := range passwords {
		if ok, err := accounts.CheckPassword(t.Context(), concurrent.CompleteID, value); err == nil && ok {
			valid++
		}
	}
	if valid != 1 {
		t.Fatal("subsequent completion replaced the installed credential")
	}
}
