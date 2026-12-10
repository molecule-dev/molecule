package app

import (
	"context"
	"crypto/rand"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/mysql"
)

func TestMySQLHTTPContract(t *testing.T) {
	raw := os.Getenv("MOLECULE_TEST_MYSQL_URL")
	if raw == "" {
		t.Skip("set MOLECULE_TEST_MYSQL_URL for the live application contract")
	}
	address, err := url.Parse(raw)
	if err != nil || address.Scheme != "mysql" || address.Host == "" {
		t.Fatal("invalid MySQL test connection")
	}
	address.Path, address.RawPath = "", ""
	admin, err := mysql.Open(t.Context(), address.String())
	if err != nil {
		t.Fatal("could not open the MySQL test service")
	}
	t.Cleanup(func() { _ = admin.Close() })
	name := "go-app-" + strings.ToLower(rand.Text())
	quoted := "`" + name + "`"
	if _, err := admin.Exec(t.Context(), "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("could not create the isolated MySQL app test database")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := admin.Exec(ctx, "DROP DATABASE "+quoted); err != nil {
			t.Error("could not remove the isolated MySQL app test database")
		}
	})
	address.Path = "/" + name
	pool, err := mysql.OpenApplication(t.Context(), address.String())
	if err != nil {
		t.Fatal("could not open the isolated MySQL app test database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	httpContract(t, pool)
}
