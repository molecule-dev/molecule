package redis

import "testing"

func TestRedisConnectionSettings(t *testing.T) {
	t.Setenv("REDIS_URL", "redis://go-user:go-fixture@localhost:6381/1")
	config := Config{Host: "localhost", Port: 6382, Database: 2, Password: "go-fallback"}
	settings, err := redisSettings(config)
	if err != nil || settings.Addr != "localhost:6381" || settings.DB != 1 || settings.Username != "go-user" || settings.Password != "go-fixture" {
		t.Fatal("Redis URL did not take precedence over separate connection settings")
	}
	t.Setenv("REDIS_URL", "")
	settings, err = redisSettings(config)
	if err != nil || settings.Addr != "localhost:6382" || settings.DB != 2 || settings.Password != "go-fallback" {
		t.Fatal("explicit Redis host, port, database, or password did not reach the client")
	}
	if _, err := redisSettings(Config{Port: -1}); err == nil {
		t.Fatal("Redis accepted an invalid port")
	}
}
