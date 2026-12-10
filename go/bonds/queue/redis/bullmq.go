package redis

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/bullmqbridge"
	"github.com/molecule-dev/molecule/go/internal/queuelifecycle"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

//go:embed bullmq.mjs
var bullMQWorker string

var errBullMQ = errors.New("BullMQ queue: Redis operation failed")
var errBullMQLease = errors.New("BullMQ queue: delivery lease is no longer active")

const bullMQMaxMessage = 1 << 20
const bullMQMaxPacket = 8 << 20
const bullMQMaxVisibility = 24 * time.Hour

// BullMQConfig selects the on-disk wire format shared with the TypeScript bond.
// NodeDir contains the installed BullMQ and ioredis packages.
type BullMQConfig struct {
	URL             string `json:"-"`
	Host            string
	Port            int
	Password        string `json:"-"`
	NodeDir         string
	Prefix          string
	Poll            time.Duration
	StalledInterval time.Duration
	RequestTimeout  time.Duration
}

func (BullMQConfig) String() string       { return "BullMQ queue configuration" }
func (cfg BullMQConfig) GoString() string { return cfg.String() }

type bullMQReply struct {
	IDs        []string       `json:"ids"`
	Names      []string       `json:"names"`
	Count      int64          `json:"count"`
	Delivery   *bullMQMessage `json:"delivery"`
	Generation string         `json:"generation"`
}

type bullMQMessage struct {
	ID         string          `json:"id"`
	Body       json.RawMessage `json:"body"`
	Attributes map[string]any  `json:"attributes,omitempty"`
	Delay      int64           `json:"delay,omitempty"`
	Attempts   int             `json:"attempts,omitempty"`
	Token      string          `json:"token,omitempty"`
	Count      int             `json:"count,omitempty"`
	Sent       int64           `json:"sent,omitempty"`
}

// BullMQProvider uses the published BullMQ job envelope and retains ownership of
// active delivery leases until acknowledgement, negative acknowledgement or expiry.
type BullMQProvider struct {
	process  *bullmqbridge.Process[bullMQReply]
	lifetime context.Context
	stop     context.CancelFunc
	poll     time.Duration
	timeout  time.Duration
	closed   atomic.Bool
	close    sync.Once
	closeErr error
}

var _ queue.Provider = (*BullMQProvider)(nil)

func (*BullMQProvider) String() string     { return "BullMQ queue provider" }
func (p *BullMQProvider) GoString() string { return p.String() }

// OpenBullMQ starts the private worker and verifies the configured Redis connection.
// Set Prefix to the matching TypeScript prefix when sharing queues deliberately.
func OpenBullMQ(ctx context.Context, config BullMQConfig) (*BullMQProvider, error) {
	if config.URL == "" {
		config.URL = os.Getenv("REDIS_URL")
	}
	settings, err := connectionSettings(Config{URL: config.URL, Host: config.Host, Port: config.Port, Password: config.Password})
	if err != nil {
		return nil, err
	}
	if config.URL == "" {
		destination := url.URL{Scheme: "redis", Host: settings.Addr, Path: "/" + strconv.Itoa(settings.DB)}
		if settings.Password != "" {
			destination.User = url.UserPassword("default", settings.Password)
		}
		config.URL = destination.String()
	}
	if config.Prefix == "" {
		config.Prefix = "molecule:queue:"
	}
	if config.NodeDir == "" {
		config.NodeDir = os.Getenv("MOLECULE_BULLMQ_NODE_DIR")
	}
	if len(config.URL) > 4096 ||
		queuewire.ValidateName(config.Prefix) != nil || strings.ContainsAny(config.Prefix, "{}") ||
		config.Poll < 0 || config.StalledInterval < 0 || config.RequestTimeout < 0 {
		return nil, errors.New("BullMQ queue: invalid connection, namespace or timing")
	}
	directory, err := filepath.Abs(config.NodeDir)
	if err != nil {
		return nil, errors.New("BullMQ queue: invalid worker directory")
	}
	if config.Poll == 0 {
		config.Poll = 50 * time.Millisecond
	}
	if config.StalledInterval == 0 {
		config.StalledInterval = 30 * time.Second
	}
	if config.RequestTimeout == 0 {
		config.RequestTimeout = 5 * time.Second
	}
	lifetime, stop := context.WithCancel(context.Background())
	process, err := bullmqbridge.Start[bullMQReply](lifetime, directory, bullMQWorker, bullMQMaxPacket, bullMQMaxPacket, nil, nil)
	if err != nil {
		stop()
		return nil, errBullMQ
	}
	p := &BullMQProvider{process: process, lifetime: lifetime, stop: stop, poll: config.Poll, timeout: config.RequestTimeout}
	init := map[string]any{"url": config.URL, "prefix": config.Prefix, "stalledInterval": max(1, config.StalledInterval.Milliseconds())}
	if _, err := p.request(ctx, map[string]any{"op": "init", "config": init}); err != nil {
		stop()
		<-process.Done()
		return nil, err
	}
	return p, nil
}

func (p *BullMQProvider) request(ctx context.Context, fields map[string]any) (bullMQReply, error) {
	if p.closed.Load() {
		return bullMQReply{}, queuewire.ErrClosed
	}
	return p.invoke(ctx, fields)
}

func (p *BullMQProvider) invoke(ctx context.Context, fields map[string]any) (bullMQReply, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	reply, err := p.process.Invoke(ctx, fields)
	switch {
	case errors.Is(err, bullmqbridge.ErrUnavailable):
		return bullMQReply{}, errBullMQ
	case err != nil:
		return bullMQReply{}, err
	case reply.Code == "lease":
		return bullMQReply{}, errBullMQLease
	case reply.Code == "closed":
		return bullMQReply{}, queuewire.ErrClosed
	case !reply.OK:
		return bullMQReply{}, errBullMQ
	default:
		return reply.Result, nil
	}
}

func (p *BullMQProvider) Ping(ctx context.Context) error {
	_, err := p.request(ctx, map[string]any{"op": "ping"})
	return err
}

func (p *BullMQProvider) Close() error {
	p.close.Do(func() {
		p.closed.Store(true)
		_, p.closeErr = p.invoke(context.Background(), map[string]any{"op": "close"})
		p.stop()
		<-p.process.Done()
	})
	return p.closeErr
}

func (p *BullMQProvider) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return queuelifecycle.Register(bindings, "Redis answers a queue command", p.Ping, p.Close)
}

func (p *BullMQProvider) List(ctx context.Context) ([]string, error) {
	result, err := p.request(ctx, map[string]any{"op": "list"})
	return result.Names, err
}

func (p *BullMQProvider) Queue(ctx context.Context, name string) (queue.Queue, error) {
	return p.Create(ctx, name, queue.Options{})
}

func (p *BullMQProvider) Create(ctx context.Context, name string, options queue.Options) (queue.Queue, error) {
	if err := bullMQName(name); err != nil {
		return nil, err
	}
	if options.FIFO || options.DeadLetter != "" || options.Retention != 0 || options.Visibility < 0 ||
		options.Visibility > bullMQMaxVisibility || options.MaxBytes < 0 || options.MaxBytes > bullMQMaxMessage ||
		options.MaxDeliveries < 0 || uint64(options.MaxDeliveries) > 1<<31-1 {
		return nil, errors.New("BullMQ queue: unsupported or invalid queue options")
	}
	if options.Visibility == 0 {
		options.Visibility = 30 * time.Second
	}
	if options.MaxBytes == 0 {
		options.MaxBytes = bullMQMaxMessage
	}
	if options.MaxDeliveries == 0 {
		options.MaxDeliveries = 3
	}
	result, err := p.request(ctx, map[string]any{"op": "open", "queue": name})
	if err != nil {
		return nil, err
	}
	if result.Generation == "" {
		return nil, errBullMQ
	}
	return &bullMQSource{provider: p, name: name, options: options, generation: result.Generation}, nil
}

func (p *BullMQProvider) Delete(ctx context.Context, name string) error {
	if err := bullMQName(name); err != nil {
		return err
	}
	_, err := p.request(ctx, map[string]any{"op": "delete", "queue": name})
	return err
}

func bullMQName(name string) error {
	if err := queuewire.ValidateName(name); err != nil || strings.ContainsAny(name, ":{}") {
		return errors.New("BullMQ queue: invalid queue name")
	}
	return nil
}

type bullMQSource struct {
	provider   *BullMQProvider
	name       string
	options    queue.Options
	generation string
}

func (s *bullMQSource) Name() string { return s.name }

func (s *bullMQSource) request(ctx context.Context, fields map[string]any) (bullMQReply, error) {
	fields["queue"] = s.name
	fields["generation"] = s.generation
	return s.provider.request(ctx, fields)
}

func (s *bullMQSource) snapshot(input queue.Message) (bullMQMessage, error) {
	message, err := queuewire.Snapshot(input, s.options.MaxBytes)
	if err != nil {
		return bullMQMessage{}, err
	}
	id := message.ID
	if id == "" {
		id = message.DeduplicationID
	}
	if id == "" {
		id = uuid.New()
	}
	_, numeric := strconv.ParseInt(id, 10, 64)
	if numeric == nil || strings.ContainsRune(id, ':') || queuewire.ValidateName(id) != nil || message.GroupID != "" {
		return bullMQMessage{}, errors.New("BullMQ queue: invalid job ID or unsupported message group")
	}
	return bullMQMessage{ID: id, Body: message.Body, Attributes: message.Attributes, Delay: message.Delay.Milliseconds(), Attempts: s.options.MaxDeliveries}, nil
}

func (s *bullMQSource) Send(ctx context.Context, input queue.Message) (string, error) {
	message, err := s.snapshot(input)
	if err != nil {
		return "", err
	}
	result, err := s.request(ctx, map[string]any{"op": "send", "message": message})
	if err != nil {
		return "", err
	}
	if len(result.IDs) != 1 || result.IDs[0] != message.ID {
		return "", errBullMQ
	}
	return result.IDs[0], nil
}

func (s *bullMQSource) SendBatch(ctx context.Context, inputs []queue.Message) ([]string, error) {
	messages := make([]json.RawMessage, 0, len(inputs))
	for _, input := range inputs {
		message, err := s.snapshot(input)
		if err != nil {
			return nil, err
		}
		raw, err := json.Marshal(message)
		if err != nil {
			return nil, err
		}
		messages = append(messages, raw)
	}
	ids := make([]string, 0, len(messages))
	for start := 0; start < len(messages); {
		end, size := start, 0
		for end < len(messages) && size+len(messages[end])+1 < bullMQMaxPacket-4096 {
			size += len(messages[end]) + 1
			end++
		}
		if end == start {
			return ids, &queue.BatchError{Confirmed: len(ids), Cause: errBullMQ}
		}
		result, err := s.request(ctx, map[string]any{"op": "batch", "messages": messages[start:end]})
		if err == nil && len(result.IDs) != end-start {
			err = errBullMQ
		}
		if err != nil {
			return ids, &queue.BatchError{Confirmed: len(ids), Cause: err}
		}
		ids = append(ids, result.IDs...)
		start = end
	}
	return ids, nil
}

func (s *bullMQSource) Receive(ctx context.Context, options queue.ReceiveOptions) ([]queue.Delivery, error) {
	if options.Limit < 0 || options.Visibility < 0 || options.Visibility > bullMQMaxVisibility || options.Wait < 0 {
		return nil, errors.New("BullMQ queue: invalid receive options")
	}
	if options.Limit == 0 {
		options.Limit = 10
	}
	if options.Visibility == 0 {
		options.Visibility = s.options.Visibility
	}
	until := time.Now().Add(options.Wait)
	var deliveries []queue.Delivery
	for len(deliveries) < options.Limit {
		result, err := s.request(ctx, map[string]any{"op": "receive", "visibility": max(1, options.Visibility.Milliseconds())})
		if err != nil {
			if len(deliveries) != 0 {
				return deliveries, nil
			}
			return nil, err
		}
		if result.Delivery != nil {
			deliveries = append(deliveries, &bullMQDelivery{source: s, message: *result.Delivery})
			continue
		}
		wait := min(time.Until(until), s.provider.poll)
		if len(deliveries) != 0 || wait <= 0 {
			break
		}
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-s.provider.lifetime.Done():
			timer.Stop()
			return nil, queuewire.ErrClosed
		}
	}
	return deliveries, nil
}

func (s *bullMQSource) Size(ctx context.Context) (int64, error) {
	result, err := s.request(ctx, map[string]any{"op": "size"})
	return result.Count, err
}

func (s *bullMQSource) Purge(ctx context.Context) error {
	_, err := s.request(ctx, map[string]any{"op": "purge"})
	return err
}

type bullMQDelivery struct {
	source  *bullMQSource
	message bullMQMessage
	mu      sync.Mutex
	settled bool
}

func (d *bullMQDelivery) Message() queue.Message {
	return queue.Message{ID: d.message.ID, Body: d.message.Body, Attributes: d.message.Attributes}
}

func (d *bullMQDelivery) Receipt() string   { return d.message.Token }
func (d *bullMQDelivery) ReceiveCount() int { return d.message.Count }
func (d *bullMQDelivery) SentAt() time.Time { return time.UnixMilli(d.message.Sent).UTC() }

func (d *bullMQDelivery) Ack(ctx context.Context) error  { return d.settle(ctx, "ack") }
func (d *bullMQDelivery) Nack(ctx context.Context) error { return d.settle(ctx, "nack") }

func (d *bullMQDelivery) settle(ctx context.Context, operation string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.settled {
		return nil
	}
	if _, err := d.source.request(ctx, map[string]any{"op": operation, "job": d.message.ID, "token": d.message.Token}); err != nil {
		return err
	}
	d.settled = true
	return nil
}
