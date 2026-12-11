package rabbitmq_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/queue/rabbitmq"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestRabbitMQConfiguration(t *testing.T) {
	t.Setenv("RABBITMQ_URL", "")
	t.Setenv("RABBITMQ_HOST", "::1")
	t.Setenv("RABBITMQ_PORT", "5672")
	t.Setenv("RABBITMQ_USER", "go-broker@scope")
	t.Setenv("RABBITMQ_PASSWORD", "go-fixture/password#?")
	t.Setenv("RABBITMQ_VHOST", "go-sandbox/tenant")
	config, err := rabbitmq.ConfigFromEnvironment()
	if err != nil {
		t.Fatal("could not construct broker URL")
	}
	uri, err := amqp.ParseURI(config.URL)
	if err != nil || uri.Host != "::1" || uri.Port != 5672 || uri.Username != "go-broker@scope" ||
		uri.Password != "go-fixture/password#?" || uri.Vhost != "go-sandbox/tenant" {
		t.Fatal("broker URL lost its encoded components")
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), "go-fixture") || strings.Contains(fmt.Sprintf("%+v %#v", config, config), "go-fixture") {
		t.Fatal("broker configuration exposed URL credentials")
	}
	t.Setenv("RABBITMQ_PORT", "65536")
	if _, err := rabbitmq.ConfigFromEnvironment(); err == nil {
		t.Fatal("out-of-range broker port accepted")
	}
	const override = "amqps://example.test:5671/%2F"
	t.Setenv("RABBITMQ_URL", override)
	config, err = rabbitmq.ConfigFromEnvironment()
	if err != nil || config.URL != override {
		t.Fatal("explicit broker URL did not take priority")
	}
	definitions := rabbitmq.SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "RABBITMQ_URL" || definitions[0].Default == nil || *definitions[0].Default == override {
		t.Fatal("secret metadata exposed a configured broker URL")
	}
}

func TestRabbitMQLive(t *testing.T) {
	address := os.Getenv("RABBITMQ_URL")
	if address == "" {
		t.Skip("set RABBITMQ_URL for live RabbitMQ conformance")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const prefix = "go-queue-"
	name := prefix + strings.ToLower(rand.Text())
	p, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect to RabbitMQ test service")
	}
	defer p.Close()
	if _, err = p.Queue(ctx, "unrelated-queue"); err == nil {
		t.Fatal("out-of-scope queue name accepted")
	}
	q, err := p.Create(ctx, name, queue.Options{Visibility: 2 * time.Second})
	if err != nil {
		t.Fatal("could not create isolated RabbitMQ queue")
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := p.Delete(cleanup, name); err != nil {
			t.Error("could not delete isolated RabbitMQ queue")
		}
	}()
	q, err = p.Queue(ctx, name)
	if err != nil {
		t.Fatal("could not open a second handle")
	}
	first := queue.Message{ID: "go-fixture-1", Body: json.RawMessage(`{"test":1}`), Attributes: map[string]any{"enabled": true}}
	second := queue.Message{ID: "go-fixture-2", Body: json.RawMessage(`{"test":2}`)}
	ids, err := q.SendBatch(ctx, []queue.Message{first, second})
	if err != nil || len(ids) != 2 || ids[0] != first.ID || ids[1] != second.ID {
		t.Fatal("confirmed batch IDs differ from sent messages")
	}
	if size, err := q.Size(ctx); err != nil || size != 2 {
		t.Fatal("broker did not report both messages")
	}
	deliveries, err := q.Receive(ctx, queue.ReceiveOptions{Visibility: 2 * time.Second})
	if err != nil || len(deliveries) != 2 {
		t.Fatal("the default pull did not deliver the sent batch")
	}
	delivered := deliveries[0].Message()
	if delivered.ID != first.ID || string(delivered.Body) != string(first.Body) || delivered.Attributes["enabled"] != true ||
		deliveries[0].ReceiveCount() != 1 || deliveries[0].SentAt().IsZero() {
		t.Fatal("delivery did not preserve payload and attributes")
	}
	if err = deliveries[0].Ack(ctx); err != nil {
		t.Fatal("ack failed")
	}
	if err = deliveries[1].Nack(ctx); err != nil {
		t.Fatal("nack failed")
	}
	retry, err := q.Receive(ctx, queue.ReceiveOptions{Visibility: time.Second, Wait: time.Second})
	if err != nil || len(retry) != 1 || retry[0].Message().ID != second.ID || retry[0].ReceiveCount() < 2 {
		t.Fatal("nack did not requeue the second message")
	}
	if err = retry[0].Ack(ctx); err != nil {
		t.Fatal("redelivered message ack failed")
	}
	if size, err := q.Size(ctx); err != nil || size != 0 {
		t.Fatal("acknowledged queue is not empty")
	}
	if _, err = q.Send(ctx, first); err != nil {
		t.Fatal("lease fixture send failed")
	}
	if _, err = q.Receive(ctx, queue.ReceiveOptions{Visibility: 100 * time.Millisecond}); err != nil {
		t.Fatal("could not lease message for timeout test")
	}
	retry, err = q.Receive(ctx, queue.ReceiveOptions{Visibility: time.Second, Wait: 2 * time.Second})
	if err != nil || len(retry) != 1 || retry[0].ReceiveCount() < 2 {
		t.Fatal("expired delivery lease was not requeued")
	}
	if err = retry[0].Ack(ctx); err != nil {
		t.Fatal("lease cleanup failed")
	}
}

func TestRabbitMQLifecycleLive(t *testing.T) {
	if os.Getenv("RABBITMQ_URL") == "" {
		t.Skip("set RABBITMQ_URL for live RabbitMQ conformance")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	provider, err := rabbitmq.OpenFromEnvironment(ctx)
	if err != nil {
		t.Fatal("could not connect to RabbitMQ test service")
	}
	defer provider.Close()
	lifecycle, err := nethttp.New(nethttp.Config{})
	if err != nil {
		t.Fatal("could not create lifecycle provider")
	}
	bindings := processlifecycle.NewBindings(nil)
	release, err := provider.RegisterLifecycle(bindings)
	if err != nil {
		t.Fatal("could not register queue lifecycle integration")
	}
	defer release()
	if err := bindings.SetProvider(lifecycle); err != nil {
		t.Fatal("could not install lifecycle provider")
	}
	lifecycle.MarkReady()
	check := lifecycle.IsReady(ctx).Checks
	if len(check) != 1 || check[0].Name != "queue" || !check[0].OK || check[0].Critical {
		t.Fatal("broker readiness was missing, unhealthy, or critical")
	}
	shutdown, err := lifecycle.RunShutdownHooks(ctx, "go-contract")
	if err != nil || len(shutdown.Hooks) != 1 || !shutdown.Hooks[0].OK || shutdown.Hooks[0].Name != "queue" {
		t.Fatal("queue shutdown hook did not run")
	}
	if err := provider.Ping(ctx); !errors.Is(err, amqp.ErrClosed) {
		t.Fatal("shutdown provider opened a new connection")
	}
}

func TestRabbitMQDelayedLive(t *testing.T) {
	address := os.Getenv("RABBITMQ_URL")
	if address == "" {
		t.Skip("set RABBITMQ_URL for live RabbitMQ conformance")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	const prefix = "go-queue-"
	name := prefix + strings.ToLower(rand.Text())
	p, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect to RabbitMQ test service")
	}
	defer p.Close()
	defer removeQueues(t, p, name, name+".go-delay.1000", name+".go-delay.250")
	q, err := p.Create(ctx, name, queue.Options{})
	if err != nil {
		t.Fatal("could not create isolated delayed delivery queue")
	}
	for _, fixture := range []queue.Message{
		{ID: "go-longer", Body: json.RawMessage(`{"test":1}`), Delay: time.Second},
		{ID: "go-shorter", Body: json.RawMessage(`{"test":2}`), Delay: 250 * time.Millisecond},
	} {
		if id, err := q.Send(ctx, fixture); err != nil || id != fixture.ID {
			t.Fatal("broker did not confirm a delayed message")
		}
	}
	if items, err := q.Receive(ctx, queue.ReceiveOptions{}); err != nil || len(items) != 0 {
		t.Fatal("delayed messages became available immediately")
	}
	for _, want := range []string{"go-shorter", "go-longer"} {
		items, err := q.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 2 * time.Second})
		if err != nil || len(items) != 1 || items[0].Message().ID != want || items[0].Ack(ctx) != nil {
			t.Fatal("delayed deliveries did not arrive in expiry order")
		}
	}
}

func TestRabbitMQDelayedInteropLive(t *testing.T) {
	address := os.Getenv("RABBITMQ_URL")
	if address == "" {
		t.Skip("set RABBITMQ_URL for live RabbitMQ conformance")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	const prefix = "go-queue-"
	name := prefix + strings.ToLower(rand.Text())
	typescriptWaitQueue := name + ".delay.250"
	provider, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect to RabbitMQ test service")
	}
	defer provider.Close()
	defer removeQueues(t, provider, name, typescriptWaitQueue, name+".go-delay.250")
	target, err := provider.Create(ctx, name, queue.Options{})
	if err != nil {
		t.Fatal("could not create isolated interop queue")
	}
	connection, err := amqp.DialConfig(address, amqp.Config{Dial: amqp.DefaultDial(3 * time.Second)})
	if err != nil {
		t.Fatal("could not connect second publisher")
	}
	defer connection.Close()
	channel, err := connection.Channel()
	if err != nil {
		t.Fatal("could not open second publisher channel")
	}
	defer channel.Close()
	// The TypeScript bond declares this wire name and arguments when parking a message.
	if _, err := channel.QueueDeclare(typescriptWaitQueue, true, false, false, false, amqp.Table{
		"x-message-ttl": int32(250), "x-dead-letter-exchange": "", "x-dead-letter-routing-key": name,
	}); err != nil {
		t.Fatal("could not declare the TypeScript delay queue")
	}
	if err := channel.PublishWithContext(ctx, "", typescriptWaitQueue, false, false, amqp.Publishing{
		MessageId: "go-interop-typescript", Body: []byte(`{"source":"typescript"}`), DeliveryMode: amqp.Persistent,
	}); err != nil {
		t.Fatal("could not publish the TypeScript delay fixture")
	}
	if _, err := target.Send(ctx, queue.Message{ID: "go-interop-native", Body: json.RawMessage(`{"source":"go"}`), Delay: 250 * time.Millisecond}); err != nil {
		t.Fatal("Go delayed send could not coexist with the TypeScript queue declaration")
	}
	want := map[string]string{"go-interop-typescript": `{"source":"typescript"}`, "go-interop-native": `{"source":"go"}`}
	for range 2 {
		items, err := target.Receive(ctx, queue.ReceiveOptions{Limit: 1, Wait: 2 * time.Second})
		if err != nil || len(items) != 1 {
			t.Fatal("both parked messages did not reach the shared destination")
		}
		message := items[0].Message()
		if string(message.Body) != want[message.ID] || items[0].Ack(ctx) != nil {
			t.Fatal("parked message did not preserve payload, ID, or acknowledgement")
		}
		delete(want, message.ID)
	}
}

func TestRabbitMQSubscriptionRecoveryLive(t *testing.T) {
	address := os.Getenv("RABBITMQ_URL")
	if address == "" {
		t.Skip("set RABBITMQ_URL for live RabbitMQ conformance")
	}
	proxy := newBrokerProxy(t, address)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const prefix = "go-queue-"
	name := prefix + strings.ToLower(rand.Text())
	dead := name + "-dead"
	publisher, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: address, Prefix: prefix})
	if err != nil {
		t.Fatal("could not connect publisher to RabbitMQ test service")
	}
	defer publisher.Close()
	defer removeQueues(t, publisher, name, dead)
	deadQueue, err := publisher.Create(ctx, dead, queue.Options{})
	if err != nil {
		t.Fatal("could not create isolated dead letter queue")
	}
	q, err := publisher.Create(ctx, name, queue.Options{DeadLetter: dead})
	if err != nil {
		t.Fatal("could not create isolated subscription queue")
	}
	provider, err := rabbitmq.Open(ctx, rabbitmq.Config{URL: proxy.address, Prefix: prefix, Prefetch: 1})
	if err != nil {
		t.Fatal("could not connect consumer to test proxy")
	}
	defer provider.Close()
	registry := new(bond.Registry)
	if err := queue.SetProvider(registry, provider); err != nil {
		t.Fatal("could not bond isolated queue provider")
	}
	type observed struct {
		id    string
		count int
	}
	events := make(chan observed, 8)
	subscription, err := queue.Subscribe(ctx, registry, name, queue.ReceiveOptions{}, func(ctx context.Context, delivery queue.Delivery) error {
		id := delivery.Message().ID
		count := delivery.ReceiveCount()
		events <- observed{id, count}
		if id == "go-fail" {
			return errors.New("fixture handler failure")
		}
		if id == "go-disconnect" && count == 1 {
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	})
	if err != nil {
		t.Fatal("broker did not register the subscriber")
	}
	defer subscription.Stop()
	send := func(id string) {
		t.Helper()
		if _, err := q.Send(ctx, queue.Message{ID: id, Body: json.RawMessage(`{}`)}); err != nil {
			t.Fatal("fixture publish failed")
		}
	}
	receive := func(id string, count int) {
		t.Helper()
		select {
		case item := <-events:
			if item.id != id || item.count != count {
				t.Fatal("unexpected delivery order or retry count")
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for live subscriber")
		}
	}
	send("go-fail")
	receive("go-fail", 1)
	receive("go-fail", 2)
	items, err := deadQueue.Receive(ctx, queue.ReceiveOptions{Wait: time.Second})
	if err != nil || len(items) != 1 || items[0].Message().ID != "go-fail" || items[0].Ack(ctx) != nil {
		t.Fatal("poison delivery did not move to the dead letter queue after retry")
	}
	send("go-disconnect")
	receive("go-disconnect", 1)
	proxy.disconnect()
	receive("go-disconnect", 2)
	send("go-after-reconnect")
	receive("go-after-reconnect", 1)
	subscription.Stop()
	select {
	case err := <-subscription.Done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal("stopping live subscription did not cancel cleanly")
		}
	case <-ctx.Done():
		t.Fatal("live subscriber did not stop")
	}
	items, err = q.Receive(ctx, queue.ReceiveOptions{Wait: 300 * time.Millisecond})
	if err != nil || len(items) != 0 {
		t.Fatal("successful deliveries were not acknowledged")
	}
}

func removeQueues(t *testing.T, p *rabbitmq.Provider, names ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, name := range names {
		if err := p.Delete(ctx, name); err != nil {
			t.Error("could not remove scoped RabbitMQ test queue")
		}
	}
}

type brokerProxy struct {
	address string
	mu      sync.Mutex
	sockets map[net.Conn]net.Conn
	closed  bool
}

func newBrokerProxy(t *testing.T, address string) *brokerProxy {
	t.Helper()
	uri, err := amqp.ParseURI(address)
	if err != nil || uri.Scheme != "amqp" || !isLoopbackHost(uri.Host) {
		t.Fatal("broker recovery test requires a loopback AMQP service")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal("could not listen on isolated AMQP proxy")
	}
	endpoint, err := url.Parse(address)
	if err != nil {
		_ = listener.Close()
		t.Fatal("invalid AMQP service URL")
	}
	endpoint.Host = listener.Addr().String()
	proxy := &brokerProxy{address: endpoint.String(), sockets: make(map[net.Conn]net.Conn)}
	t.Cleanup(func() {
		_ = listener.Close()
		proxy.mu.Lock()
		proxy.closed = true
		proxy.mu.Unlock()
		proxy.disconnect()
	})
	go func() {
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			broker, err := net.DialTimeout("tcp", net.JoinHostPort(uri.Host, strconv.Itoa(uri.Port)), time.Second)
			if err != nil {
				_ = client.Close()
				continue
			}
			proxy.mu.Lock()
			if proxy.closed {
				proxy.mu.Unlock()
				_ = client.Close()
				_ = broker.Close()
				return
			}
			proxy.sockets[client] = broker
			proxy.mu.Unlock()
			go proxy.relay(client, broker)
		}
	}()
	return proxy
}

func isLoopbackHost(host string) bool {
	return host == "localhost" || net.ParseIP(host).IsLoopback()
}

func (p *brokerProxy) relay(client, broker net.Conn) {
	defer func() {
		_ = client.Close()
		_ = broker.Close()
		p.mu.Lock()
		delete(p.sockets, client)
		p.mu.Unlock()
	}()
	go func() {
		_, _ = io.Copy(broker, client)
		_ = broker.Close()
	}()
	_, _ = io.Copy(client, broker)
}

func (p *brokerProxy) disconnect() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for client, broker := range p.sockets {
		_ = client.Close()
		_ = broker.Close()
	}
}
