package memcached

import (
	"slices"
	"testing"
)

func TestMemcachedConfiguration(t *testing.T) {
	t.Setenv("MEMCACHED_SERVERS", "127.0.0.1:11211, [::1]:11212")
	t.Setenv("MEMCACHED_HOST", "go-cache-host")
	t.Setenv("MEMCACHED_PORT", "11213")
	for _, test := range []struct {
		config Config
		want   []string
	}{
		{Config{}, []string{"127.0.0.1:11211", "[::1]:11212"}},
		{Config{Host: "::1"}, []string{"[::1]:11213"}},
		{Config{Port: 11214}, []string{"go-cache-host:11214"}},
		{Config{Host: "ignored", Servers: []string{"127.0.0.1:11215"}}, []string{"127.0.0.1:11215"}},
	} {
		addresses, err := serverAddresses(test.config)
		if err != nil || !slices.Equal(addresses, test.want) {
			t.Fatal("the selected Memcached server list changed")
		}
	}
	for _, config := range []Config{{Servers: []string{"127.0.0.1:0"}}, {Port: 65536}, {Timeout: -1}, {MaxIdleConns: -1}} {
		if _, err := serverAddresses(config); err == nil {
			t.Fatal("invalid Memcached configuration was accepted")
		}
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "MEMCACHED_SERVERS" || definitions[0].Required == nil || *definitions[0].Required {
		t.Fatal("the managed Memcached binding must be optional in configuration reports")
	}
}
