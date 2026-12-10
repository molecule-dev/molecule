package rabbitmq_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/rabbitmq"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestPublishedRabbitMQProviderLive(t *testing.T) {
	address, reference := os.Getenv("RABBITMQ_URL"), os.Getenv("MOLECULE_TEST_RABBITMQ_NODE_DIR")
	if address == "" || reference == "" {
		t.Skip("requires an isolated RabbitMQ broker and the pinned TypeScript provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned RabbitMQ provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	const prefix = "go-queue-"
	name := prefix + strings.ToLower(rand.Text())
	provider, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect the Go RabbitMQ fixture")
	}
	defer provider.Close()
	defer removeQueues(t, provider, name, name+".delay.250")
	handle, err := provider.Create(ctx, name, queue.Options{})
	if err != nil {
		t.Fatal("could not declare the scoped RabbitMQ fixture")
	}
	if _, err := handle.Send(ctx, queue.Message{ID: "go-native-reference", Body: json.RawMessage(`{"source":"go"}`),
		Attributes: map[string]any{"go-delivered": true}}); err != nil {
		t.Fatal("the Go RabbitMQ send did not reach the scoped queue")
	}
	if _, err := handle.Send(ctx, queue.Message{ID: "go-native-retry", Body: json.RawMessage(`{"source":"go"}`)}); err != nil {
		t.Fatal("the Go RabbitMQ send did not reach the scoped subscription")
	}
	const script = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [dir,name] = process.argv.slice(1);
assert.match(name,/^go-queue-[a-z0-9]+$/);
const entry = join(dir,'node_modules','@molecule','api-queue-rabbitmq','dist','index.js');
const {createProvider} = await import(pathToFileURL(entry));
const provider = await createProvider({url:process.env.GO_REFERENCE_RABBITMQ_URL});
try {
  const queue = provider.queue(name);
  const [received] = await queue.receive({maxMessages:1});
  assert.equal(received.id,'go-native-reference');
  assert.deepEqual(received.body,{source:'go'});
  assert.equal(received.attributes['go-delivered'],true);
  assert.ok(received.sentTimestamp instanceof Date);
  await received.ack();
  await received.ack();
  await received.nack();
  await new Promise((resolve,reject) => {
    let attempts=0;
    const timer=setTimeout(()=>{ stop(); reject(new Error('subscription did not settle')); },5000);
    const stop=queue.subscribe((delivery)=>{
      if (delivery.id!=='go-native-retry' || delivery.body?.source!=='go' || delivery.receiveCount!==1) {
        clearTimeout(timer); stop(); reject(new Error('unexpected subscription delivery')); return;
      }
      if (++attempts===1) throw new Error('synthetic retry');
      clearTimeout(timer); stop(); resolve();
    },{maxMessages:1});
  });
  assert.equal(await queue.size(),0);
  await queue.send({id:'go-purge',body:{}});
  assert.equal(await queue.size(),1);
  await queue.purge();
  assert.equal(await queue.size(),0);
  const messages = Array.from({length:11},(_,index)=>({id:'go-reference-'+index,body:{index},attributes:{'go-delivered':true}}));
  assert.deepEqual(await queue.sendBatch(messages),messages.map(row=>row.id));
  await queue.send({id:'go-reference-delayed',body:{index:11},delaySeconds:0.25});
} finally {
  await provider.close();
}
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, name)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_RABBITMQ_URL=" + address}
	if err := command.Run(); err != nil {
		t.Fatal("the pinned TypeScript RabbitMQ provider could not exchange messages with Go")
	}
	received, err := handle.Receive(ctx, queue.ReceiveOptions{Wait: time.Second})
	if err != nil || len(received) != 10 {
		t.Fatal("the Go default pull did not match the published ten-message batch")
	}
	for index, delivery := range received {
		assertReferenceDelivery(t, ctx, delivery, fmt.Sprintf("go-reference-%d", index), index, true)
	}
	for index, id := range []string{"go-reference-10", "go-reference-delayed"} {
		items, err := handle.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 2 * time.Second})
		if err != nil || len(items) != 1 {
			t.Fatal("the remaining TypeScript messages did not reach Go")
		}
		assertReferenceDelivery(t, ctx, items[0], id, index+10, index == 0)
	}
}

func assertReferenceDelivery(t *testing.T, ctx context.Context, delivery queue.Delivery, id string, index int, attributes bool) {
	t.Helper()
	message := delivery.Message()
	var body struct{ Index int }
	if message.ID != id || json.Unmarshal(message.Body, &body) != nil || body.Index != index ||
		attributes && message.Attributes["go-delivered"] != true {
		t.Fatal("the TypeScript delivery lost its identity, payload or headers")
	}
	if err := delivery.Ack(ctx); err != nil {
		t.Fatal("Go could not acknowledge the TypeScript message")
	}
}

func TestPublishedRabbitMQQueueArgumentsAndDeadLetters(t *testing.T) {
	address, reference := os.Getenv("RABBITMQ_URL"), os.Getenv("MOLECULE_TEST_RABBITMQ_NODE_DIR")
	if address == "" || reference == "" {
		t.Skip("requires an isolated RabbitMQ broker and the pinned TypeScript provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned RabbitMQ provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	prefix := "go-queue-policy-" + strings.ToLower(rand.Text())
	name, deadName := prefix+".events", prefix+".dead"
	provider, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect the scoped RabbitMQ fixture")
	}
	defer provider.Close()
	defer removeQueues(t, provider, name, deadName)
	dead, err := provider.Create(ctx, deadName, queue.Options{})
	if err != nil {
		t.Fatal("could not declare the Go dead-letter target")
	}
	if _, err := provider.Create(ctx, name, queue.Options{Retention: 200 * time.Millisecond, MaxBytes: 1024, DeadLetter: deadName}); err != nil {
		t.Fatal("could not declare the Go broker policy")
	}
	const referenceProgram = `
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-queue-rabbitmq'
const [name, dead] = process.argv.slice(1)
assert.match(name,/^go-queue-policy-[a-z0-9]+\.events$/)
assert.match(dead,/^go-queue-policy-[a-z0-9]+\.dead$/)
const provider = await createProvider({url:process.env.GO_REFERENCE_RABBITMQ_URL,prefetch:1})
try {
  provider.queue(dead)
  const events = await provider.createQueue(name,{messageRetentionSeconds:0.2,maxMessageSize:1024,deadLetterQueue:{name:dead}})
  assert.equal(await events.send({id:'go-expired',body:{index:41},attributes:{'go-delivered':true}}),'go-expired')
  assert.deepEqual(new Set(await provider.listQueues()),new Set([name,dead]))
} finally {
  await provider.close()
}`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", referenceProgram, name, deadName)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_RABBITMQ_URL=" + address}
	if err := command.Run(); err != nil {
		t.Fatal("the published RabbitMQ provider could not reuse the Go broker policy")
	}
	items, err := dead.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 3 * time.Second})
	if err != nil || len(items) != 1 {
		t.Fatal("the shared queue did not route its expired message to the dead-letter target")
	}
	assertReferenceDelivery(t, ctx, items[0], "go-expired", 41, true)
	if count, err := dead.Size(ctx); err != nil || count != 0 {
		t.Fatal("the acknowledged dead-letter queue did not drain")
	}
}
