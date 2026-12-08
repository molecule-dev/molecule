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
	encoded, scope, err := motherDuckDSN(config)
	if err != nil {
		t.Fatal(err)
	}
	options, err := url.ParseQuery(encoded)
	if err != nil || options.Get("motherduck_token") != fixture || options.Get("threads") != "2" ||
		strings.Contains(scope, fixture) || strings.Contains(fmt.Sprintf("%#v", config), fixture) {
		t.Fatal("native MotherDuck options changed credentials or exposed their values")
	}
	instanceCache.Lock()
	instanceCache.remoteIdentities[config.ConnectionString] = scope
	instanceCache.Unlock()
	defer func() {
		instanceCache.Lock()
		delete(instanceCache.remoteIdentities, config.ConnectionString)
		instanceCache.Unlock()
	}()
	config.Token = incomingFixture
	incoming, incomingScope, err := motherDuckDSN(config)
	if err != nil || incomingScope == scope {
		t.Fatal("different credentials were treated as the same scope")
	}
	if _, err := openFile(config.ConnectionString, incoming, incomingScope, true); !errors.Is(err, ErrConflict) {
		t.Fatalf("an open or previous credential scope can be reused for a different credential: %v", err)
	}
	config.Settings["motherduck_token"] = fixtureReplacement
	if _, _, err := motherDuckDSN(config); !errors.Is(err, ErrConfig) {
		t.Fatalf("generic driver options override the scoped credential: %v", err)
	}
}
