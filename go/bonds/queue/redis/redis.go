// Package redis implements Go queue leases persisted in Redis.
package redis

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/queuewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config scopes Redis queue keys to an explicit application namespace.
type Config struct {
	URL       string `json:"-"`
	Prefix    string
	Poll      time.Duration
	NackDelay time.Duration
}

func (Config) String() string     { return "Redis queue configuration" }
func (c Config) GoString() string { return c.String() }

// Provider owns one shared Redis connection pool.
type Provider struct {
	client    *native.Client
	prefix    string
	poll      time.Duration
	nackDelay time.Duration
}

var _ queue.Provider = (*Provider)(nil)

func (*Provider) String() string     { return "Redis queue provider" }
func (p *Provider) GoString() string { return p.String() }

// Open connects using Redis bindings when a URL is omitted and verifies readiness.
func Open(ctx context.Context, config Config) (*Provider, error) {
	if config.Prefix == "" {
		config.Prefix = "molecule:go:queue"
	}
	if err := queuewire.ValidateName(config.Prefix); err != nil || strings.ContainsAny(config.Prefix, "{}") || config.Poll < 0 || config.NackDelay < 0 {
		return nil, errors.New("redis queue: invalid namespace or timing")
	}
	if config.Poll == 0 {
		config.Poll = 50 * time.Millisecond
	}
	if config.URL == "" {
		config.URL = os.Getenv("REDIS_URL")
	}
	settings := &native.Options{Addr: net.JoinHostPort(envOr("REDIS_HOST", "localhost"), envOr("REDIS_PORT", "6379")), Password: os.Getenv("REDIS_PASSWORD")}
	if config.URL != "" {
		var err error
		settings, err = native.ParseURL(config.URL)
		if err != nil {
			return nil, errors.New("redis queue: invalid Redis URL")
		}
	}
	settings.ContextTimeoutEnabled = true
	settings.MaxRetries = -1
	client := native.NewClient(settings)
	provider := &Provider{client: client, prefix: config.Prefix, poll: config.Poll, nackDelay: config.NackDelay}
	if err := provider.Ping(ctx); err != nil {
		_ = client.Close()
		return nil, err
	}
	return provider, nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func (p *Provider) registry() string { return p.prefix + ":registry" }

func (p *Provider) Ping(ctx context.Context) error {
	return redisError(ctx, p.client.Ping(ctx).Err())
}

func (p *Provider) Close() error {
	return redisError(context.Background(), p.client.Close())
}

func (p *Provider) List(ctx context.Context) ([]string, error) {
	names, err := p.client.HKeys(ctx, p.registry()).Result()
	slices.Sort(names)
	return names, redisError(ctx, err)
}

func (p *Provider) Queue(ctx context.Context, name string) (queue.Queue, error) {
	return p.Create(ctx, name, queue.Options{})
}

type persistedOptions struct {
	Generation string
	Options    queue.Options
}

func (p *Provider) Create(ctx context.Context, name string, options queue.Options) (queue.Queue, error) {
	if err := queuewire.ValidateName(name); err != nil {
		return nil, err
	}
	if options.FIFO || options.DeadLetter != "" {
		return nil, errors.New("redis queue: grouped FIFO and routing to a second queue are unavailable")
	}
	if options.Visibility < 0 || options.Retention < 0 || options.MaxDeliveries < 0 || options.MaxBytes < 0 {
		return nil, errors.New("redis queue: invalid queue options")
	}
	if options.Visibility == 0 {
		options.Visibility = 30 * time.Second
	}
	if options.MaxDeliveries == 0 {
		options.MaxDeliveries = 3
	}
	if options.MaxBytes == 0 {
		options.MaxBytes = 1 << 20
	}
	settings := persistedOptions{Generation: uuid.New(), Options: options}
	encoded, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	present, err := p.client.HSetNX(ctx, p.registry(), name, encoded).Result()
	if err != nil {
		return nil, redisError(ctx, err)
	}
	if present {
		return p.handle(name, string(encoded), settings), nil
	}
	return p.lookup(ctx, name)
}

func (p *Provider) lookup(ctx context.Context, name string) (*source, error) {
	encoded, err := p.client.HGet(ctx, p.registry(), name).Result()
	if errors.Is(err, native.Nil) {
		return nil, queuewire.ErrClosed
	}
	if err != nil {
		return nil, redisError(ctx, err)
	}
	var settings persistedOptions
	if json.Unmarshal([]byte(encoded), &settings) != nil || settings.Generation == "" || len(settings.Generation) != 36 {
		return nil, errors.New("redis queue: invalid persisted configuration")
	}
	return p.handle(name, encoded, settings), nil
}

func (p *Provider) handle(name, encoded string, settings persistedOptions) *source {
	base := p.prefix + ":" + settings.Generation
	return &source{provider: p, name: name, settings: encoded, options: settings.Options, keys: []string{
		p.registry(), base + ":ready", base + ":leased", base + ":messages", base + ":attempts", base + ":receipts",
		base + ":sent", base + ":dedup", base + ":retention", base + ":sequence", base + ":failed",
	}}
}

func (p *Provider) Delete(ctx context.Context, name string) error {
	source, err := p.lookup(ctx, name)
	if errors.Is(err, queuewire.ErrClosed) {
		return nil
	}
	if err != nil {
		return err
	}
	err = source.run(ctx, clearScript, "delete").Err()
	if errors.Is(redisError(ctx, err), queuewire.ErrClosed) {
		return nil
	}
	return redisError(ctx, err)
}

func redisError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, native.ErrClosed) || strings.Contains(err.Error(), "MOLECULE_QUEUE_CLOSED") {
		return queuewire.ErrClosed
	}
	return errors.New("redis queue: Redis operation failed")
}

type source struct {
	provider *Provider
	name     string
	settings string
	options  queue.Options
	keys     []string
}

func (s *source) Name() string { return s.name }

func (s *source) run(ctx context.Context, script *native.Script, args ...any) *native.Cmd {
	return script.Run(ctx, s.provider.client, s.keys, append([]any{s.name, s.settings}, args...)...)
}

func (s *source) Send(ctx context.Context, message queue.Message) (string, error) {
	message, err := queuewire.Snapshot(message, s.options.MaxBytes)
	if err != nil {
		return "", err
	}
	if message.ID == "" {
		message.ID = message.DeduplicationID
		if message.ID == "" {
			message.ID = uuid.New()
		}
	}
	encoded, err := json.Marshal(message)
	if err != nil {
		return "", err
	}
	id, err := s.run(ctx, sendScript, message.ID, encoded, millis(message.Delay), millis(s.options.Retention)).Text()
	return id, redisError(ctx, err)
}

func (s *source) SendBatch(ctx context.Context, messages []queue.Message) ([]string, error) {
	ids := make([]string, 0, len(messages))
	for _, message := range messages {
		id, err := s.Send(ctx, message)
		if err != nil {
			return ids, &queue.BatchError{Confirmed: len(ids), Cause: err}
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func (s *source) Receive(ctx context.Context, options queue.ReceiveOptions) ([]queue.Delivery, error) {
	if options.Limit < 0 || options.Visibility < 0 || options.Wait < 0 {
		return nil, errors.New("redis queue: invalid receive options")
	}
	if options.Limit == 0 {
		options.Limit = 10
	}
	if options.Visibility == 0 {
		options.Visibility = s.options.Visibility
	}
	deadline := time.Now().Add(options.Wait)
	for {
		items, err := s.run(ctx, receiveScript, min(options.Limit, 100), millis(options.Visibility), uuid.New(), s.options.MaxDeliveries).Slice()
		if err != nil {
			return nil, redisError(ctx, err)
		}
		result := make([]queue.Delivery, 0, len(items))
		for _, item := range items {
			decoded, err := s.decode(item)
			if err != nil {
				return nil, err
			}
			result = append(result, decoded)
		}
		remaining := time.Until(deadline)
		if len(result) != 0 || remaining <= 0 {
			return result, nil
		}
		timer := time.NewTimer(min(remaining, s.provider.poll))
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		}
	}
}

func millis(duration time.Duration) int64 {
	if duration <= 0 {
		return 0
	}
	return max(1, duration.Milliseconds())
}

func (s *source) Size(ctx context.Context) (int64, error) {
	result, err := s.run(ctx, sizeScript).Int64()
	return result, redisError(ctx, err)
}

func (s *source) Purge(ctx context.Context) error {
	return redisError(ctx, s.run(ctx, clearScript, "purge").Err())
}

type delivery struct {
	owner   *source
	message queue.Message
	member  string
	receipt string
	count   int
	sent    time.Time
}

func (s *source) decode(value any) (*delivery, error) {
	failure := errors.New("redis queue: invalid delivery record")
	fields, ok := value.([]any)
	if !ok || len(fields) != 5 {
		return nil, failure
	}
	member, memberOK := fields[0].(string)
	raw, rawOK := fields[1].(string)
	receipt, receiptOK := fields[2].(string)
	count, countOK := fields[3].(int64)
	timestamp, timeOK := fields[4].(string)
	millis, err := strconv.ParseInt(timestamp, 10, 64)
	var message queue.Message
	if !memberOK || !rawOK || !receiptOK || !countOK || !timeOK || err != nil || json.Unmarshal([]byte(raw), &message) != nil {
		return nil, failure
	}
	return &delivery{owner: s, message: message, member: member, receipt: receipt, count: int(count), sent: time.UnixMilli(millis).UTC()}, nil
}

func (d *delivery) Message() queue.Message {
	copy, _ := queuewire.Snapshot(d.message, 0)
	return copy
}
func (d *delivery) Receipt() string                { return d.receipt }
func (d *delivery) ReceiveCount() int              { return d.count }
func (d *delivery) SentAt() time.Time              { return d.sent }
func (d *delivery) Ack(ctx context.Context) error  { return d.finish(ctx, "ack") }
func (d *delivery) Nack(ctx context.Context) error { return d.finish(ctx, "nack") }

func (d *delivery) finish(ctx context.Context, action string) error {
	return redisError(ctx, d.owner.run(ctx, settleScript, d.member, d.receipt, action, millis(d.owner.provider.nackDelay)).Err())
}
