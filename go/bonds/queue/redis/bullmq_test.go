package redis_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/redis"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestBullMQQueueExchangesPublishedMessages(t *testing.T) {
	address := os.Getenv("MOLECULE_TEST_BULLMQ_REDIS_URL")
	directory := os.Getenv("MOLECULE_TEST_BULLMQ_NODE_DIR")
	if address == "" || directory == "" {
		t.Skip("requires an isolated Redis service and the pinned BullMQ dependencies")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	const name = "go-published-queue"
	const expiryQueue = "go-lease-recovery"
	prefix := "go-bullmq-" + uuid.New()
	config := redis.BullMQConfig{URL: address, NodeDir: directory, Prefix: prefix, StalledInterval: 100 * time.Millisecond}
	provider, err := redis.OpenBullMQ(ctx, config)
	if err != nil {
		t.Fatal("could not start the Go BullMQ provider")
	}
	t.Cleanup(func() { _ = provider.Close() })
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, owned := range []string{name, expiryQueue} {
			if err := provider.Delete(cleanup, owned); err != nil {
				t.Error("could not remove an isolated BullMQ queue")
			}
		}
	})
	handle, err := provider.Queue(ctx, name)
	if err != nil {
		t.Fatal("could not open the Go BullMQ queue")
	}
	peer, err := redis.OpenBullMQ(ctx, config)
	if err != nil {
		t.Fatal("could not open a second Go BullMQ connection")
	}
	t.Cleanup(func() { _ = peer.Close() })
	second, err := peer.Queue(ctx, name)
	if err != nil {
		t.Fatal("could not open the shared queue on a second worker")
	}
	ids, err := handle.SendBatch(ctx, []queue.Message{
		{DeduplicationID: "go-immediate", Body: json.RawMessage(`{"mode":"go-immediate"}`), Attributes: map[string]any{"go-origin": "go-native"}},
		{ID: "go-delayed", Body: json.RawMessage(`"go-delayed"`), Delay: 300 * time.Millisecond},
	})
	if err != nil || strings.Join(ids, ",") != "go-immediate,go-delayed" {
		t.Fatal("Go did not publish the expected IDs")
	}
	if duplicate, err := handle.Send(ctx, queue.Message{DeduplicationID: "go-immediate", Body: json.RawMessage(`"go-ignored"`)}); err != nil || duplicate != "go-immediate" {
		t.Fatal("BullMQ deduplication did not preserve the original ID")
	}
	const published = `
import assert from 'node:assert/strict'
import { Queue as BullQueue } from 'bullmq'
import Redis from 'ioredis'
import { createProvider } from '@molecule/api-queue-redis'

const [name,prefix] = process.argv.slice(1)
const url = process.env.GO_REFERENCE_REDIS_URL
const provider = createProvider({url,prefix})
const connection = new Redis(url, {maxRetriesPerRequest:1})
connection.on('error', () => {})
const broker = new BullQueue(name, {prefix,connection})
broker.on('error', () => {})
try {
  await provider.ping()
  const q = provider.queue(name)
  const waiting = await q.receive({maxMessages:10})
  const original = waiting.find(job => job.id === 'go-immediate')
  assert.deepEqual(original.body, {mode:'go-immediate'})
  assert.deepEqual(original.attributes, {'go-origin':'go-native'})
  assert.equal(original.receiveCount,1)
  assert.ok(original.sentTimestamp instanceof Date)
  await original.ack()
  let stop
  try {
    await new Promise((resolve,reject) => {
      const timeout=setTimeout(() => reject(new Error('published worker timed out')), 6000)
      stop=q.subscribe(async job => {
        try {
          assert.equal(job.id,'go-delayed')
          assert.equal(job.body,'go-delayed')
          await job.ack()
          clearTimeout(timeout)
          resolve()
        } catch (error) { clearTimeout(timeout); reject(error); throw error }
      })
    })
  } finally { stop?.() }
  assert.deepEqual(await q.sendBatch([
    {id:'go-published',body:{mode:'go-published'},attributes:{'go-origin':'go-typescript'}},
    {id:'go-published-delayed',body:null,delaySeconds:1},
  ]), ['go-published','go-published-delayed'])
  await broker.add('message', {mode:'go-legacy'}, {jobId:'go-legacy'})
  process.stdout.write('go-shared')
} finally {
  await provider.close()
  await broker.close()
  connection.disconnect()
}
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", published, name, prefix)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_REDIS_URL=" + address}
	output, err := command.Output()
	if err != nil || string(output) != "go-shared" {
		t.Fatal("the published BullMQ bond could not exchange messages with the Go provider")
	}
	leased, err := handle.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 2 * time.Second})
	if err != nil || len(leased) != 1 || leased[0].Message().ID != "go-published" || leased[0].ReceiveCount() != 1 || leased[0].SentAt().IsZero() ||
		leased[0].Message().Attributes["go-origin"] != "go-typescript" || string(leased[0].Message().Body) != `{"mode":"go-published"}` {
		t.Fatal("Go did not lease the published message and its attributes")
	}
	prior := leased[0]
	next, err := second.Receive(ctx, queue.ReceiveOptions{Limit: 1})
	if err != nil || len(next) != 1 || next[0].Message().ID != "go-legacy" || len(next[0].Message().Attributes) != 0 ||
		string(next[0].Message().Body) != `{"mode":"go-legacy"}` {
		t.Fatal("the active Go lease was delivered twice or the legacy job could not be decoded")
	}
	if err := next[0].Ack(ctx); err != nil {
		t.Fatal("Go could not acknowledge the legacy BullMQ job")
	}
	if err := prior.Nack(ctx); err != nil {
		t.Fatal("Go could not hand the failed job back to BullMQ retry processing")
	}
	redelivered, err := second.Receive(ctx, queue.ReceiveOptions{Limit: 2, Wait: 4 * time.Second})
	if err != nil || len(redelivered) == 0 {
		t.Fatal("BullMQ did not promote delayed or retried jobs")
	}
	if len(redelivered) == 1 {
		extra, err := second.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 4 * time.Second})
		if err != nil || len(extra) != 1 {
			t.Fatal("BullMQ did not deliver both delayed and retried jobs")
		}
		redelivered = append(redelivered, extra...)
	}
	for _, delivery := range redelivered {
		switch delivery.Message().ID {
		case "go-published":
			if delivery.ReceiveCount() != 2 || delivery.Receipt() == prior.Receipt() {
				t.Fatal("the BullMQ retry did not create a fresh delivery")
			}
		case "go-published-delayed":
			if delivery.ReceiveCount() != 1 || string(delivery.Message().Body) != "null" {
				t.Fatal("the published delayed job changed")
			}
		default:
			t.Fatal("received an unexpected job in the isolated queue")
		}
		if err := delivery.Ack(ctx); err != nil {
			t.Fatal("Go could not acknowledge a shared delayed job")
		}
	}
	if count, err := handle.Size(ctx); err != nil || count != 0 {
		t.Fatal("the shared queue retained waiting or active messages after acknowledgement")
	}
	if names, err := provider.List(ctx); err != nil || !slices.Equal(names, []string{name}) {
		t.Fatal("BullMQ did not list the queue opened by this provider")
	}
	if _, err := handle.Send(ctx, queue.Message{ID: "go-purged", Body: json.RawMessage(`true`)}); err != nil || handle.Purge(ctx) != nil {
		t.Fatal("the BullMQ queue could not purge its waiting fixture")
	}
	if count, err := handle.Size(ctx); err != nil || count != 0 {
		t.Fatal("the BullMQ queue retained a purged job")
	}
	// BullMQ shares a stalled-check interval across workers on a queue. Use a
	// separate queue so the published worker's default interval cannot race
	// with the shorter fixture interval.
	expiring, err := provider.Queue(ctx, expiryQueue)
	if err != nil {
		t.Fatal("could not open the lease recovery fixture")
	}
	recovery, err := peer.Queue(ctx, expiryQueue)
	if err != nil {
		t.Fatal("could not start the secondary lease recovery fixture")
	}
	if _, err := expiring.Send(ctx, queue.Message{ID: "go-expiring-lease", Body: json.RawMessage(`true`)}); err != nil {
		t.Fatal("could not send the lease recovery fixture")
	}
	short, err := expiring.Receive(ctx, queue.ReceiveOptions{Limit: 1, Visibility: 80 * time.Millisecond})
	if err != nil || len(short) != 1 {
		t.Fatal("could not obtain the initial BullMQ lease")
	}
	recovered, err := recovery.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 4 * time.Second})
	if err != nil || len(recovered) != 1 || recovered[0].Message().ID != "go-expiring-lease" ||
		recovered[0].ReceiveCount() != 2 || recovered[0].Receipt() == short[0].Receipt() {
		t.Fatal("the expired BullMQ lease did not recover for a second worker")
	}
	if err := short[0].Ack(ctx); err == nil {
		t.Fatal("a stale BullMQ lease was able to acknowledge the new delivery")
	}
	if err := recovered[0].Ack(ctx); err != nil {
		t.Fatal("could not acknowledge the recovered BullMQ delivery")
	}
	if err := provider.Delete(ctx, name); err != nil {
		t.Fatal("the shared queue could not be deleted")
	}
	if _, err := provider.Queue(ctx, name); err != nil {
		t.Fatal("could not reopen the isolated queue")
	}
	if _, err := handle.Size(ctx); !errors.Is(err, queuewire.ErrClosed) {
		t.Fatal("an old Go handle remained valid after deletion and recreation")
	}
}

func TestBullMQQueueStartupFailsWithoutLoggingCredentials(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_BULLMQ_NODE_DIR")
	if directory == "" {
		t.Skip("requires the pinned BullMQ dependencies")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	destination := listener.Addr().String()
	_ = listener.Close()
	const synthetic = "go-synthetic-queue-password"
	config := redis.BullMQConfig{
		URL: "redis://go-fixture:" + synthetic + "@" + destination + "/0", Password: synthetic,
		Prefix: "go-bullmq-unavailable", NodeDir: directory, RequestTimeout: 500 * time.Millisecond,
	}
	start := time.Now()
	provider, err := redis.OpenBullMQ(t.Context(), config)
	if provider != nil {
		_ = provider.Close()
		t.Fatal("BullMQ reported readiness without a live Redis broker")
	}
	if err == nil || time.Since(start) > 3*time.Second || strings.Contains(fmt.Sprintf("%+v %#v %v", config, config, err), synthetic) {
		t.Fatal("BullMQ startup did not fail promptly with a sanitized diagnostic")
	}
}
