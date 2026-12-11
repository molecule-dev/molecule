package file

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/paracrine"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func privateTestDir(t *testing.T) string {
	t.Helper()
	root, err := os.MkdirTemp(t.TempDir(), "go-mailbox-")
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func openTestStore(t *testing.T, root string, clock func() time.Time) *Store {
	t.Helper()
	store, err := Open(t.Context(), Config{RootDir: root, Clock: clock})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := store.Close(); err != nil {
			t.Error(err)
		}
	})
	return store
}

func mustSend(t *testing.T, store *Store, input paracrine.SendInput) paracrine.Message {
	t.Helper()
	msg, err := store.Send(t.Context(), input)
	if err != nil {
		t.Fatal(err)
	}
	return msg
}

func TestParacrineRegistryAndMailboxContract(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	if _, err := paracrine.RequireProvider(registry); !errors.Is(err, paracrine.ErrUnbonded) || paracrine.HasProvider(registry) {
		t.Fatal("an empty registry assumed a local store")
	}
	for _, agent := range []paracrine.AgentID{"bench-1", "claude:pid42", "a_b.c@host", "Z9"} {
		if !paracrine.ValidAgentID(agent) {
			t.Fatalf("valid identity was rejected: %q", agent)
		}
	}
	for _, agent := range []paracrine.AgentID{"../escape", "a/b", "b?x", "b#f", "has space", "", "%2e%2e", paracrine.Broadcast} {
		if paracrine.ValidAgentID(agent) {
			t.Fatal("invalid identity was accepted")
		}
	}
	now := time.Date(2026, time.December, 7, 22, 0, 0, 0, time.UTC)
	store := openTestStore(t, privateTestDir(t), func() time.Time { return now })
	if err := paracrine.SetProvider(registry, store); err != nil {
		t.Fatal(err)
	}
	provider, err := paracrine.RequireProvider(registry)
	if err != nil || provider != store || !paracrine.HasProvider(registry) {
		t.Fatal("paracrine registry did not retain the named store")
	}
	subject := "Go receipt protocol"
	m1 := mustSend(t, store, paracrine.SendInput{From: "go-a", To: "go-b", Subject: &subject, Body: "go-one"})
	m2 := mustSend(t, store, paracrine.SendInput{From: "go-a", To: paracrine.Broadcast, Body: "go-two", ThreadID: &m1.ID})
	m3 := mustSend(t, store, paracrine.SendInput{From: "go-b", To: "go-c", Body: "go-three"})
	if m1.ID >= m2.ID || m2.ID >= m3.ID || m2.SentAt != "2026-12-07T22:00:00.000Z" {
		t.Fatal("equal timestamps did not retain store insertion order")
	}
	for _, reader := range []paracrine.AgentID{"go-b", "go-c", "go-late"} {
		messages, err := provider.Receive(ctx, paracrine.Query{For: reader, Since: now})
		want := []string{m2.ID}
		if reader == "go-b" {
			want = []string{m1.ID, m2.ID}
		} else if reader == "go-c" {
			want = []string{m2.ID, m3.ID}
		}
		got := make([]string, 0, len(messages))
		for _, message := range messages {
			got = append(got, message.ID)
		}
		if err != nil || !slices.Equal(got, want) {
			t.Fatalf("incorrect mailbox routing for %s: %v", reader, err)
		}
	}
	if _, err := provider.Send(ctx, paracrine.SendInput{From: "../go", To: "go-b", Body: "go-drop"}); err == nil {
		t.Fatal("provider accepted a path-like sender")
	}
	for range 2 {
		if err := provider.Ack(ctx, m1.ID, "go-b"); err != nil {
			t.Fatal(err)
		}
	}
	reads, err := provider.Reads(ctx, m1.ID)
	if err != nil || !reflect.DeepEqual(reads, []paracrine.Read{{MessageID: m1.ID, By: "go-b", At: iso(now)}}) {
		t.Fatal("read receipt was lost or duplicated")
	}
	prefix, err := provider.Receive(ctx, paracrine.Query{For: "go-b", SubjectPrefix: "Go receipt"})
	if err != nil || len(prefix) != 1 || prefix[0].ID != m1.ID {
		t.Fatal("explicit reads consumed the mailbox or broke prefix filtering")
	}
	unread, err := provider.Receive(ctx, paracrine.Query{For: "go-b", UnreadOnly: true})
	if err != nil || len(unread) != 1 || unread[0].ID != m2.ID {
		t.Fatal("explicit ack did not narrow only unread messages")
	}
	if n, err := provider.Purge(ctx, paracrine.PurgeOptions{Before: now}); err != nil || n != 0 {
		t.Fatal("purge included the before bound")
	}
	if n, err := provider.Purge(ctx, paracrine.PurgeOptions{Before: now.Add(time.Millisecond)}); err != nil || n != 3 {
		t.Fatalf("purge did not delete precisely the selected rows: %v", err)
	}
	if retained, err := provider.Reads(ctx, m1.ID); err != nil || !reflect.DeepEqual(reads, retained) {
		t.Fatal("default retention removed a receipt")
	}
}

func TestParacrineConcurrentStartupPreservesFirstMessages(t *testing.T) {
	root := privateTestDir(t)
	ctx := t.Context()
	const workers = 8
	start := make(chan struct{})
	var group sync.WaitGroup
	for range workers {
		group.Go(func() {
			<-start
			store, err := Open(ctx, Config{RootDir: root})
			if err != nil {
				t.Errorf("concurrent mailbox startup failed: %v", err)
				return
			}
			if _, err := store.Send(ctx, paracrine.SendInput{From: "go-wal-sender", To: "go-wal-receiver", Body: "go-first-message"}); err != nil {
				t.Errorf("first send after concurrent startup failed: %v", err)
			}
			if err := store.Close(); err != nil {
				t.Errorf("concurrent test store could not close: %v", err)
			}
		})
	}
	close(start)
	group.Wait()
	reader := openTestStore(t, root, nil)
	pending, err := reader.Pending(ctx, "go-wal-receiver")
	if err != nil || len(pending) != workers {
		t.Fatalf("concurrent startup did not retain every committed delivery: got %d, %v", len(pending), err)
	}
}

func TestParacrineConcurrentClaimsAndLeaseOwnership(t *testing.T) {
	ctx := t.Context()
	root := privateTestDir(t)
	var milliseconds atomic.Int64
	milliseconds.Store(1796652000000)
	now := func() time.Time { return time.UnixMilli(milliseconds.Load()) }
	one, two := openTestStore(t, root, now), openTestStore(t, root, now)
	broadcast := mustSend(t, one, paracrine.SendInput{From: "go-a", To: paracrine.Broadcast, Body: "go-broadcast"})
	direct := mustSend(t, two, paracrine.SendInput{From: "go-a", To: "go-recipient", Body: "go-direct"})
	pending, err := one.Pending(ctx, "go-recipient")
	if err != nil || len(pending) != 2 || pending[0] != broadcast.ID+".json" || pending[1] != direct.ID+".json" {
		t.Fatalf("pending delivery filenames are missing: %v", err)
	}
	const workers = 12
	results := make(chan Claim, workers)
	failures := make(chan error, workers)
	var wg sync.WaitGroup
	limit := 1
	for i := range workers {
		wg.Go(func() {
			store := one
			if i%2 == 1 {
				store = two
			}
			page, err := store.ClaimPending(ctx, "go-recipient", ClaimOptions{Limit: &limit})
			if err != nil {
				failures <- err
			}
			for _, claim := range page.Claims {
				results <- claim
			}
		})
	}
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		t.Error(err)
	}
	claims := make(map[string]ClaimReference)
	for claim := range results {
		if _, exists := claims[claim.MessageID]; exists {
			t.Fatal("two simultaneous claimers owned the same delivery")
		}
		claims[claim.MessageID] = claim.ClaimReference
	}
	if len(claims) != 2 {
		t.Fatal("direct or late-registered broadcast delivery was missed")
	}
	milliseconds.Add(30001)
	reissued, err := two.ClaimPending(ctx, "go-recipient", ClaimOptions{Limit: &limit})
	if err != nil || len(reissued.Claims) != 1 || reissued.Claims[0].MessageID != direct.ID || reissued.Hidden < 1 ||
		reissued.Claims[0].ClaimToken == claims[direct.ID].ClaimToken {
		t.Fatalf("expired claim was not reissued in direct-before-broadcast order: %v", err)
	}
	if err := one.AcknowledgeClaims(ctx, []ClaimReference{claims[direct.ID]}, "go-recipient"); err != nil {
		t.Fatal(err)
	}
	if err := one.ReleaseClaims(ctx, []ClaimReference{claims[direct.ID]}); err != nil {
		t.Fatal(err)
	}
	if receipts, err := two.Reads(ctx, direct.ID); err != nil || len(receipts) != 0 {
		t.Fatal("old generation acknowledged a live claim")
	}
	fresh := []ClaimReference{reissued.Claims[0].ClaimReference}
	if err := two.ReleaseClaims(ctx, fresh); err != nil {
		t.Fatal(err)
	}
	retry, err := one.ClaimPending(ctx, "go-recipient", ClaimOptions{Limit: &limit})
	if err != nil || len(retry.Claims) != 1 || retry.Claims[0].MessageID != direct.ID || retry.Claims[0].ClaimToken == fresh[0].ClaimToken {
		t.Fatal("release did not expose the delivery under a new token")
	}
	if err := one.AcknowledgeClaims(ctx, []ClaimReference{retry.Claims[0].ClaimReference}, "go-recipient"); err != nil {
		t.Fatal(err)
	}
	reads, err := two.Reads(ctx, direct.ID)
	if err != nil || len(reads) != 1 || reads[0].By != "go-recipient.delivered" {
		t.Fatal("durable delivery receipt lost its declared wire shape")
	}
	unread, err := two.Receive(ctx, paracrine.Query{For: "go-recipient", UnreadOnly: true})
	if err != nil || len(unread) != 2 {
		t.Fatal("a delivery receipt incorrectly changed the unread mailbox")
	}
	if n, err := two.Purge(ctx, paracrine.PurgeOptions{Before: now(), IncludeReceipts: true}); err != nil || n != 2 {
		t.Fatalf("explicit purge did not remove delivered messages: %v", err)
	}
	if receipts, err := one.Reads(ctx, direct.ID); err != nil || len(receipts) != 0 {
		t.Fatal("explicit receipt purge did not remove the matching receipt")
	}
}

func TestParacrinePublishedTypeScriptInteroperability(t *testing.T) {
	dependencies := os.Getenv("MOLECULE_TEST_PARACRINE_NODE_DIR")
	if dependencies == "" {
		t.Skip("test requires the pinned TypeScript provider in MOLECULE_TEST_PARACRINE_NODE_DIR")
	}
	root := privateTestDir(t)
	store := openTestStore(t, root, nil)
	item := mustSend(t, store, paracrine.SendInput{From: "go-writer", To: "go-reader", Body: "go-portable"})
	const script = `
		import { createProvider } from '@molecule/api-paracrine-file'
		import assert from 'node:assert/strict'
		const [rootDir, id] = process.argv.slice(1)
		const store = createProvider({ rootDir })
		try {
			const [item] = await store.receive({ for: 'go-reader', unreadOnly: true })
			assert.equal(item.id, id)
			assert.equal(item.from, 'go-writer')
			assert.equal(item.body, 'go-portable')
			const { claims } = await store.claimPending('go-reader')
			assert.deepEqual(claims.map(claim => claim.messageId), [id])
			await store.acknowledgeClaims(claims, 'go-reader')
			await store.ack(id, 'go-reader')
			await store.send({ from: 'go-reader', to: 'go-writer', body: 'go-node-reply', threadId: id })
		} finally {
			store.close()
		}
	`
	cmd := exec.CommandContext(t.Context(), "node", "--no-warnings", "--input-type=module", "-e", script, root, item.ID)
	cmd.Dir = dependencies
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := cmd.Run(); err != nil {
		t.Fatalf("the pinned TypeScript provider could not use the Go mailbox: %v", err)
	}
	reads, err := store.Reads(t.Context(), item.ID)
	if err != nil || len(reads) != 2 || reads[0].By != "go-reader.delivered" || reads[1].By != "go-reader" {
		t.Fatal("Go store did not observe the TypeScript provider's committed receipts")
	}
	reply, err := store.ClaimPending(t.Context(), "go-writer", ClaimOptions{})
	if err != nil || len(reply.Claims) != 1 || reply.Claims[0].Message.Body != "go-node-reply" ||
		reply.Claims[0].Message.ThreadID == nil || *reply.Claims[0].Message.ThreadID != item.ID {
		t.Fatal("Go store did not claim the reply from the TypeScript provider")
	}
}

func TestParacrineRefusesUnsafeRootAndWireShape(t *testing.T) {
	target := filepath.Join(t.TempDir(), "go-private")
	ctx := t.Context()
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(ctx, Config{RootDir: target}); err == nil {
		t.Fatal("mailbox default accepted a directory readable by other users")
	}
	if err := os.Chmod(target, 0o700); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(t.TempDir(), "go-foreign")
	if err := os.WriteFile(foreign, []byte("go-unrelated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(foreign, filepath.Join(target, "paracrine.sqlite")); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(ctx, Config{RootDir: target}); err == nil {
		t.Fatal("mailbox followed a database symlink")
	}
	raw, err := json.Marshal(paracrine.Message{ID: "go-id", SentAt: "go-time", SendInput: paracrine.SendInput{From: "go-a", To: "go-b", Body: "go-body"}})
	if err != nil || string(raw) != `{"id":"go-id","sentAt":"go-time","from":"go-a","to":"go-b","body":"go-body"}` {
		t.Fatalf("unexpected mailbox wire fields: %s (%v)", raw, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	store := openTestStore(t, privateTestDir(t), nil)
	if _, err := store.Send(cancelled, paracrine.SendInput{From: "go-a", To: "go-b"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled message was accepted: %v", err)
	}
}
