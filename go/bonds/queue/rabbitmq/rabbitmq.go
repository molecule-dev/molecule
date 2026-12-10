// Package rabbitmq implements Molecule queues on AMQP 0-9-1.
package rabbitmq

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"sort"
	"strings"
	"sync"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/molecule-dev/molecule/go/core/queue"
)

// Config chooses an AMQP connection and a queue-name scope.
type Config struct {
	URL      string `json:"-"`
	Prefix   string
	Prefetch int
}

func (Config) String() string     { return "RabbitMQ queue configuration" }
func (c Config) GoString() string { return c.String() }

// Provider owns a broker connection.
type Provider struct {
	config Config
	ctx    context.Context
	stop   context.CancelFunc
	conn   *amqp.Connection
	dialed chan struct{}
	mu     sync.RWMutex
	known  map[string]struct{}
}

var _ queue.Provider = (*Provider)(nil)

func (*Provider) String() string     { return "RabbitMQ queue provider" }
func (p *Provider) GoString() string { return p.String() }

// Open connects to RabbitMQ and validates that a channel can be opened.
func Open(ctx context.Context, cfg Config) (*Provider, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := amqp.ParseURI(cfg.URL); err != nil || cfg.URL == "" {
		return nil, errors.New("rabbitmq: invalid broker URL")
	}
	if cfg.Prefetch < 0 || cfg.Prefetch > 100 {
		return nil, errors.New("rabbitmq: invalid prefetch limit")
	}
	lifetime, stop := context.WithCancel(context.Background())
	p := &Provider{config: cfg, ctx: lifetime, stop: stop, known: make(map[string]struct{})}
	if err := p.Ping(ctx); err != nil {
		return nil, errors.Join(err, p.Close())
	}
	return p, nil
}

func (p *Provider) name(name string) error {
	if name == "" || len(name) > 200 || strings.ContainsAny(name, "\x00\r\n") ||
		strings.HasPrefix(name, "amq.") || p.config.Prefix != "" && !strings.HasPrefix(name, p.config.Prefix) {
		return errors.New("rabbitmq: invalid queue name or scope")
	}
	return nil
}

func (p *Provider) channel(ctx context.Context) (*amqp.Channel, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		p.mu.Lock()
		if p.ctx.Err() != nil {
			p.mu.Unlock()
			return nil, amqp.ErrClosed
		}
		if conn := p.conn; conn != nil && !conn.IsClosed() {
			p.mu.Unlock()
			return conn.Channel()
		}
		if dialed := p.dialed; dialed != nil {
			p.mu.Unlock()
			select {
			case <-dialed:
				continue
			case <-p.ctx.Done():
				return nil, amqp.ErrClosed
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		p.dialed = make(chan struct{})
		p.mu.Unlock()
		conn, err := p.dial(ctx)
		p.mu.Lock()
		closed := p.ctx.Err() != nil
		if err == nil && !closed {
			p.conn = conn
		}
		close(p.dialed)
		p.dialed = nil
		p.mu.Unlock()
		if err != nil {
			return nil, err
		}
		if closed {
			_ = conn.CloseDeadline(time.Now().Add(time.Second))
			return nil, amqp.ErrClosed
		}
		return conn.Channel()
	}
}

func (p *Provider) dial(parent context.Context) (*amqp.Connection, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	stop := context.AfterFunc(p.ctx, cancel)
	defer stop()
	var stopHandshake func() bool
	conn, err := amqp.DialConfig(p.config.URL, amqp.Config{
		Heartbeat: 10 * time.Second,
		Dial: func(network, address string) (net.Conn, error) {
			socket, err := (&net.Dialer{}).DialContext(ctx, network, address)
			if err != nil {
				return nil, err
			}
			stopHandshake = context.AfterFunc(ctx, func() { _ = socket.Close() })
			return socket, nil
		},
	})
	if stopHandshake != nil {
		stopHandshake()
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("rabbitmq: could not connect to broker")
	}
	if err := ctx.Err(); err != nil {
		_ = conn.CloseDeadline(time.Now().Add(time.Second))
		return nil, err
	}
	return conn, nil
}

// Queue obtains a handle to an existing queue, or creates one using the default options.
func (p *Provider) Queue(ctx context.Context, name string) (queue.Queue, error) {
	if err := p.name(name); err != nil {
		return nil, err
	}
	channel, err := p.channel(ctx)
	if err != nil {
		return nil, err
	}
	_, err = channel.QueueDeclarePassive(name, true, false, false, false, nil)
	_ = channel.Close() // An unsuccessful declaration already closes the channel.
	var brokerError *amqp.Error
	if errors.As(err, &brokerError) && brokerError.Code == amqp.NotFound {
		return p.Create(ctx, name, queue.Options{})
	}
	if err != nil {
		return nil, err
	}
	p.remember(name)
	return &handle{provider: p, name: name}, nil
}

// Create creates a durable queue. Time-to-live and a dead-letter routing key
// are implemented using native RabbitMQ queue arguments.
func (p *Provider) Create(ctx context.Context, name string, options queue.Options) (queue.Queue, error) {
	if err := p.name(name); err != nil {
		return nil, err
	}
	if options.Visibility < 0 || options.Retention < 0 || options.MaxBytes < 0 || options.MaxDeliveries < 0 {
		return nil, errors.New("rabbitmq: invalid queue options")
	}
	args := amqp.Table{}
	if options.Retention > 0 {
		args["x-message-ttl"] = options.Retention.Milliseconds()
	}
	if options.MaxBytes > 0 {
		args["x-max-length-bytes"] = int64(options.MaxBytes)
	}
	if options.DeadLetter != "" {
		if err := p.name(options.DeadLetter); err != nil {
			return nil, err
		}
		args["x-dead-letter-exchange"] = ""
		args["x-dead-letter-routing-key"] = options.DeadLetter
	}
	if options.MaxDeliveries > 0 {
		args["x-queue-type"] = "quorum"
		args["x-delivery-limit"] = int64(options.MaxDeliveries)
	}
	channel, err := p.channel(ctx)
	if err != nil {
		return nil, err
	}
	defer channel.Close()
	if _, err = channel.QueueDeclare(name, true, false, false, false, args); err != nil {
		return nil, err
	}
	p.remember(name)
	return &handle{provider: p, name: name, visibility: options.Visibility}, nil
}

func (p *Provider) remember(name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.known[name] = struct{}{}
}

// Delete removes one scoped queue.
func (p *Provider) Delete(ctx context.Context, name string) error {
	if err := p.name(name); err != nil {
		return err
	}
	channel, err := p.channel(ctx)
	if err != nil {
		return err
	}
	defer channel.Close()
	var brokerError *amqp.Error
	if _, err = channel.QueueDelete(name, false, false, false); err != nil &&
		!(errors.As(err, &brokerError) && brokerError.Code == amqp.NotFound) {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.known, name)
	return nil
}

// List returns the queues seen by this provider. Ping checks broker availability.
func (p *Provider) List(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	result := make([]string, 0, len(p.known))
	for name := range p.known {
		result = append(result, name)
	}
	sort.Strings(result)
	return result, nil
}

// Ping performs a channel handshake with the broker.
func (p *Provider) Ping(ctx context.Context) error {
	channel, err := p.channel(ctx)
	if err != nil {
		return err
	}
	return channel.Close()
}

// Close disconnects the provider and returns unacknowledged leases to the broker.
func (p *Provider) Close() error {
	p.stop()
	p.mu.Lock()
	conn := p.conn
	p.conn = nil
	p.mu.Unlock()
	if conn == nil {
		return nil
	}
	err := conn.CloseDeadline(time.Now().Add(5 * time.Second))
	if errors.Is(err, amqp.ErrClosed) {
		return nil
	}
	return err
}

type handle struct {
	provider   *Provider
	name       string
	visibility time.Duration
}

var _ queue.Queue = (*handle)(nil)

func (h *handle) Name() string { return h.name }

func (h *handle) Send(ctx context.Context, message queue.Message) (string, error) {
	if message.Delay < 0 || message.Delay > 7*24*time.Hour {
		return "", errors.New("rabbitmq: invalid message delay")
	}
	if !json.Valid(message.Body) {
		return "", errors.New("rabbitmq: message body must be valid JSON")
	}
	wire := amqp.Publishing{ContentType: "application/json", DeliveryMode: amqp.Persistent,
		MessageId: message.ID, Body: message.Body, Timestamp: time.Now().UTC(), Headers: amqp.Table(message.Attributes)}
	if wire.MessageId == "" {
		wire.MessageId = rand.Text()
	}
	if err := wire.Headers.Validate(); err != nil {
		return "", errors.New("rabbitmq: invalid message attributes")
	}
	channel, err := h.provider.channel(ctx)
	if err != nil {
		return "", err
	}
	defer channel.Close()
	destination := h.name
	if message.Delay > 0 {
		if _, err := channel.QueueInspect(h.name); err != nil {
			return "", err
		}
		delay := message.Delay.Round(time.Millisecond)
		delay = max(delay, time.Millisecond)
		// Go's parking queue expires when idle. Keep its declaration separate
		// from the TypeScript parking queue so both can route to the same target.
		destination = fmt.Sprintf("%s.go-delay.%d", h.name, delay.Milliseconds())
		args := amqp.Table{
			"x-message-ttl":             delay.Milliseconds(),
			"x-expires":                 (delay + time.Minute).Milliseconds(),
			"x-dead-letter-exchange":    "",
			"x-dead-letter-routing-key": h.name,
		}
		if _, err := channel.QueueDeclare(destination, true, false, false, false, args); err != nil {
			return "", err
		}
	}
	returns := channel.NotifyReturn(make(chan amqp.Return, 1))
	if err = channel.Confirm(false); err != nil {
		return "", err
	}
	confirm, err := channel.PublishWithDeferredConfirmWithContext(ctx, "", destination, true, false, wire)
	if err != nil {
		return "", err
	}
	ok, err := confirm.WaitContext(ctx)
	if err != nil {
		return "", err
	}
	select {
	case <-returns:
		return "", errors.New("rabbitmq: broker could not route message")
	default:
	}
	if !ok {
		return "", errors.New("rabbitmq: broker rejected message")
	}
	return wire.MessageId, nil
}

func (h *handle) SendBatch(ctx context.Context, messages []queue.Message) ([]string, error) {
	result := make([]string, 0, len(messages))
	for _, message := range messages {
		id, err := h.Send(ctx, message)
		if err != nil {
			return result, &queue.BatchError{Confirmed: len(result), Cause: err}
		}
		result = append(result, id)
	}
	return result, nil
}

func (h *handle) Receive(ctx context.Context, options queue.ReceiveOptions) ([]queue.Delivery, error) {
	limit := options.Limit
	if limit == 0 {
		limit = 10
	}
	if limit < 1 || limit > 100 || options.Wait < 0 || options.Visibility < 0 {
		return nil, errors.New("rabbitmq: invalid receive options")
	}
	visibility := options.Visibility
	if visibility == 0 {
		visibility = h.visibility
	}
	if visibility == 0 {
		visibility = 30 * time.Second
	}
	deadline := time.Now().Add(options.Wait)
	for {
		result, err := h.receiveOnce(ctx, limit, visibility)
		if err != nil || len(result) > 0 || !time.Now().Before(deadline) {
			return result, err
		}
		timer := time.NewTimer(min(100*time.Millisecond, time.Until(deadline)))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

func (h *handle) receiveOnce(ctx context.Context, limit int, visibility time.Duration) ([]queue.Delivery, error) {
	channel, err := h.provider.channel(ctx)
	if err != nil {
		return nil, err
	}
	deliveries := make([]*delivery, 0, limit)
	for range limit {
		item, found, err := channel.Get(h.name, false)
		if err != nil {
			_ = channel.Close() // Closing requeues any leases from this unfinished batch.
			return nil, err
		}
		if !found {
			break
		}
		deliveries = append(deliveries, &delivery{value: item})
	}
	if len(deliveries) == 0 {
		return []queue.Delivery{}, channel.Close()
	}
	l := &leases{channel: channel, remaining: len(deliveries)}
	out := make([]queue.Delivery, len(deliveries))
	for i, item := range deliveries {
		item.leases = l
		item.mu.Lock()
		item.timer = time.AfterFunc(visibility, func() {
			// A disconnected broker has already released its deliveries.
			_ = item.Nack(context.Background())
		})
		item.mu.Unlock()
		out[i] = item
	}
	return out, nil
}

func (h *handle) Size(ctx context.Context) (int64, error) {
	channel, err := h.provider.channel(ctx)
	if err != nil {
		return 0, err
	}
	defer channel.Close()
	result, err := channel.QueueInspect(h.name)
	return int64(result.Messages), err
}

func (h *handle) Purge(ctx context.Context) error {
	channel, err := h.provider.channel(ctx)
	if err != nil {
		return err
	}
	defer channel.Close()
	_, err = channel.QueuePurge(h.name, false)
	return err
}

type leases struct {
	channel   *amqp.Channel
	mu        sync.Mutex
	remaining int
}

type delivery struct {
	value   amqp.Delivery
	leases  *leases
	mu      sync.Mutex
	settled bool
	timer   *time.Timer
}

func (d *delivery) Message() queue.Message {
	body := json.RawMessage(d.value.Body)
	if !json.Valid(body) {
		body, _ = json.Marshal(string(body))
	}
	id := d.value.MessageId
	if id == "" {
		id = d.Receipt()
	}
	return queue.Message{ID: id, Body: body, Attributes: map[string]any(d.value.Headers)}
}
func (d *delivery) Receipt() string { return fmt.Sprint(d.value.DeliveryTag) }
func (d *delivery) ReceiveCount() int {
	if count, ok := d.value.Headers["x-delivery-count"].(int64); ok {
		return int(count) + 1
	}
	if d.value.Redelivered {
		return 2
	}
	return 1
}
func (d *delivery) SentAt() time.Time              { return d.value.Timestamp }
func (d *delivery) Ack(ctx context.Context) error  { return d.finish(ctx, true, false) }
func (d *delivery) Nack(ctx context.Context) error { return d.finish(ctx, false, true) }

func (d *delivery) finish(ctx context.Context, ack, requeue bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.settled {
		return nil
	}
	if d.leases != nil {
		d.leases.mu.Lock()
		defer d.leases.mu.Unlock()
	}
	var err error
	if ack {
		err = d.value.Ack(false)
	} else {
		err = d.value.Nack(false, requeue)
	}
	if err != nil {
		return err
	}
	d.settled = true
	if d.leases == nil {
		return nil
	}
	d.timer.Stop()
	d.leases.remaining--
	if d.leases.remaining == 0 {
		return d.leases.channel.Close()
	}
	return nil
}
