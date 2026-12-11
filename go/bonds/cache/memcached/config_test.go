package memcached

import (
	"bufio"
	"context"
	"errors"
	"net"
	"slices"
	"testing"
	"time"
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

func TestMemcachedReadinessCancellation(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	requested := make(chan string, 1)
	closed := make(chan error, 1)
	go func() {
		connection, err := listener.Accept()
		if err != nil {
			closed <- err
			return
		}
		defer connection.Close()
		reader := bufio.NewReader(connection)
		line, err := reader.ReadString('\n')
		if err != nil {
			closed <- err
			return
		}
		requested <- line
		_, err = reader.ReadByte()
		closed <- err
	}()
	provider, err := New(Config{Servers: []string{listener.Addr().String()}, Namespace: "go-readiness", Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- provider.Ping(ctx) }()
	select {
	case line := <-requested:
		if line != "version\r\n" {
			t.Fatal("unexpected Memcached readiness request")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the Memcached readiness fixture did not receive a probe")
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Memcached readiness did not preserve caller cancellation: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Memcached readiness ignored caller cancellation")
	}
	select {
	case err := <-closed:
		if err == nil {
			t.Fatal("the canceled readiness connection was not closed")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the canceled readiness fixture kept its connection")
	}
}
