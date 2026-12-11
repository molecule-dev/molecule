package redis

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRedisCacheConfiguration(t *testing.T) {
	t.Setenv("REDIS_URL", "redis://127.0.0.1:6379/2")
	t.Setenv("REDIS_HOST", "go-redis-host")
	t.Setenv("REDIS_PORT", "6380")
	t.Setenv("REDIS_PASSWORD", "go-fixture-password")
	if options, err := settings(Config{}); err != nil || options.Addr != "127.0.0.1:6379" || options.DB != 2 || options.Password != "" {
		t.Fatal("the environment Redis URL did not take precedence over ambient host settings")
	}
	noRetries := 0
	config := Config{Host: "::1", Database: 3, CommandTimeout: 400 * time.Millisecond, MaxRetries: &noRetries}
	if options, err := settings(config); err != nil || options.Addr != "[::1]:6380" || options.DB != 3 ||
		options.Password != "go-fixture-password" || options.ReadTimeout != config.CommandTimeout || options.WriteTimeout != config.CommandTimeout || options.MaxRetries != -1 {
		t.Fatal("explicit Redis settings lost precedence, timeouts, or retry policy")
	}
	config.URL = "rediss://go-fixture-user:go-fixture-credential@localhost:6381/4"
	client, err := NewClient(config)
	if err != nil || client.Options().DB != 4 || client.Options().TLSConfig == nil {
		t.Fatal("the standalone Redis client did not use the explicit TLS URL")
	}
	t.Cleanup(func() { _ = client.Close() })
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), "go-fixture-") || strings.Contains(fmt.Sprintf("%#v %+v", config, config), "go-fixture-") {
		t.Fatal("formatted Redis settings disclosed credentials")
	}
	if _, err := New(Config{}); err == nil {
		t.Fatal("a remote cache could be wired without an application namespace")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "REDIS_URL" || definitions[0].Required == nil || *definitions[0].Required {
		t.Fatal("the managed Redis binding must be optional in configuration reports")
	}
}
