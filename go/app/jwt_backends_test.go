package app

import (
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/jwt/jsonwebtoken"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteRSASessionProvider(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-rsa-session.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	verifyAppRSAProvider(t, pool)
}

func TestPostgreSQLRSASessionProvider(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not connect to the isolated PostgreSQL session fixture")
	}
	verifyAppRSAProvider(t, pool)
}

func verifyAppRSAProvider(t *testing.T, pool database.Pool) {
	t.Helper()
	keys, err := jwt.GenerateRSAKeyPair()
	if err != nil {
		t.Fatal("could not initialize the app's RSA signer fixture")
	}
	provider, err := jsonwebtoken.New(jsonwebtoken.Config{Algorithm: jwt.RS256, SigningKey: keys.PrivateKey, VerificationKey: keys.PublicKey})
	if err != nil {
		t.Fatal("could not configure the app's RSA signer fixture")
	}
	fixture := newResourceFixture(t, Config{Database: pool, Tokens: provider.Sessions(), Resources: []Resource{ResourceUser},
		RequiredSingletons: []string{jwt.Category, jwt.ClaimsCategory}})
	accountToken, userID := fixture.signup("go-rsa-signed-user")
	claims, err := jwt.Verify(t.Context(), fixture.runtime.Registry(), accountToken, jwt.VerifyOptions{Algorithms: []jwt.Algorithm{jwt.RS256}})
	if err != nil || claims.Payload["userId"] != userID || claims.Header["alg"] != "RS256" {
		t.Fatal("account session did not use the configured application RSA key")
	}
	fixture.call(200, "GET", "/api/users/"+userID, accountToken, "")
	other, err := jwt.Sign(t.Context(), fixture.runtime.Registry(), jwt.Payload{"userId": userID}, jwt.SignOptions{})
	if err != nil {
		t.Fatal("the app could not sign a non-session token using the same configured provider")
	}
	fixture.call(401, "GET", "/api/users/"+userID, other, "")
}
