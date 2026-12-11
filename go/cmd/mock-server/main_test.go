package main

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMockCommandServesLiveLoopbackFixtures(t *testing.T) {
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "go-articles.json"), []byte(`[{"name":"go-sample-article"}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	pipe, output := io.Pipe()
	defer pipe.Close()
	done := make(chan error, 1)
	go func() {
		err := run(ctx, []string{"--fixtures", directory, "-p", "0", "--state", "empty"}, output, io.Discard)
		_ = output.CloseWithError(err)
		done <- err
	}()
	line, err := bufio.NewReader(pipe).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	address, err := url.Parse(strings.TrimSpace(line))
	if err != nil || address.Hostname() != "127.0.0.1" || address.Port() == "0" {
		t.Fatal("command did not announce a live loopback port")
	}
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()
	for _, fixture := range []struct{ path, response string }{
		{"/api/go-articles", `[]`},
		{"/api/go-articles?_state=success", `[{"name":"go-sample-article"}]`},
		{"/health", `"appType":"custom"`},
	} {
		response, err := client.Get(address.String() + fixture.path)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || response.StatusCode != http.StatusOK || !strings.Contains(string(body), fixture.response) {
			t.Fatalf("unexpected fixture response for %s", fixture.path)
		}
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("mock server did not close with its application context")
	}
}
