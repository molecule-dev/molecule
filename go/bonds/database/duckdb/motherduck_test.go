package duckdb

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
)

func TestMotherDuckNativeCredentialScope(t *testing.T) {
	const fixture = "go-motherduck-fixture+part"
	const incomingFixture = "go-motherduck-other"
	const fixtureReplacement = "go-replacement"
	config := MotherDuckConfig{ConnectionString: "md:go-fixture-store", Token: fixture, Settings: map[string]string{"threads": "2"}}
	catalog, encoded, scope, err := motherDuckDSN(config)
	if err != nil {
		t.Fatal(err)
	}
	options, err := url.ParseQuery(encoded)
	if err != nil || catalog != config.ConnectionString || options.Get("motherduck_token") != fixture || options.Get("threads") != "2" ||
		strings.Contains(scope, fixture) || strings.Contains(fmt.Sprintf("%#v", config), fixture) {
		t.Fatal("native MotherDuck options changed credentials or exposed their values")
	}
	instanceCache.Lock()
	instanceCache.remoteIdentities[catalog] = scope
	instanceCache.Unlock()
	defer func() {
		instanceCache.Lock()
		delete(instanceCache.remoteIdentities, catalog)
		instanceCache.Unlock()
	}()
	config.Token = incomingFixture
	config.ConnectionString = catalog + "?threads=2"
	incomingCatalog, incoming, incomingScope, err := motherDuckDSN(config)
	if err != nil || incomingCatalog != catalog || incomingScope == scope {
		t.Fatal("different credentials were treated as the same scope")
	}
	if _, err := openFile(incomingCatalog, incoming, incomingScope, true); !errors.Is(err, ErrConflict) {
		t.Fatalf("an open or previous credential scope can be reused for a different credential: %v", err)
	}
	config.Settings["motherduck_token"] = fixtureReplacement
	if _, _, _, err := motherDuckDSN(config); !errors.Is(err, ErrConfig) {
		t.Fatalf("generic driver options override the scoped credential: %v", err)
	}
}

func TestMotherDuckDSNSettingsAndIdentity(t *testing.T) {
	const catalog = "md:go-remote-config"
	config := MotherDuckConfig{ConnectionString: catalog + "?session_name=go%20fixture&threads=1", Token: "go-token-fixture",
		Settings: map[string]string{"threads": "2"}}
	path, encoded, identity, err := motherDuckDSN(config)
	options, parseErr := url.ParseQuery(encoded)
	if err != nil || parseErr != nil || path != catalog || options.Get("threads") != "2" || options.Get("session_name") != "go fixture" {
		t.Fatal("MotherDuck URL settings or explicit precedence changed")
	}
	config.ConnectionString = catalog + "?threads=2&session_name=go+fixture"
	_, _, equivalent, err := motherDuckDSN(config)
	if err != nil || equivalent != identity {
		t.Fatal("equivalent settings produced a different credential scope")
	}
	for _, parameter := range []string{"motherduck_token=go-override", "motherduck%5Ftoken=go-override", "threads=1&threads=2", "session_name=%0A", "session_name=%"} {
		config.ConnectionString = catalog + "?" + parameter
		if _, _, _, err := motherDuckDSN(config); !errors.Is(err, ErrConfig) {
			t.Fatal("ambiguous or credential-bearing MotherDuck parameters reached the driver")
		}
	}
}
