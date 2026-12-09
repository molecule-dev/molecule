package webhookwire

import (
	"bytes"
	"container/list"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Config struct {
	Timeout                                time.Duration
	AllowHTTP                              bool
	SignatureHeader                        string
	MaxRegistrations, MaxLog, MaxBodyBytes int
	DefaultRetries                         int
}

type Metadata struct {
	Registration webhook.Registration
	retries      int
	headers      http.Header
}

type Attempt struct {
	webhook.Delivery
	Key string
}

func (a Attempt) Result() webhook.Result {
	return webhook.Result{WebhookID: a.WebhookID, DeliveryID: a.ID, Status: a.Status, Success: a.Success, DurationMS: a.DurationMS}
}

type State struct {
	config        Config
	sender        Sender
	mu            sync.RWMutex
	registrations map[string]Metadata
	order         []string
	log           list.List
	deliveries    map[string]*list.Element
}

func NewState(config Config, sender Sender) (*State, error) {
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	if config.SignatureHeader == "" {
		config.SignatureHeader = "X-Webhook-Signature"
	}
	if !headerName(config.SignatureHeader) || reserved(config.SignatureHeader) || config.Timeout < 0 ||
		config.DefaultRetries < 0 || config.DefaultRetries > 10 {
		return nil, errors.New("webhook: invalid signature header or delivery timing")
	}
	for _, field := range []struct {
		value    *int
		fallback int
	}{
		{&config.MaxRegistrations, 1000}, {&config.MaxLog, 1000}, {&config.MaxBodyBytes, 64 << 10},
	} {
		if *field.value < 0 {
			return nil, errors.New("webhook: negative storage or payload limit")
		}
		if *field.value == 0 {
			*field.value = field.fallback
		}
	}
	if sender == nil {
		sender = NewTransport(config.Timeout, config.AllowHTTP)
	}
	return &State{config: config, sender: sender, registrations: make(map[string]Metadata), deliveries: make(map[string]*list.Element)}, nil
}

func (s *State) Register(ctx context.Context, address string, events []string, options webhook.Options) (webhook.Registration, error) {
	if err := ctx.Err(); err != nil {
		return webhook.Registration{}, err
	}
	if len(address) > 8192 || s.sender.Validate(address) != nil {
		return webhook.Registration{}, ErrDestination
	}
	if len(events) == 0 || len(events) > 100 {
		return webhook.Registration{}, errors.New("webhook: a registration must include between one and 100 events")
	}
	for _, event := range events {
		if !validEvent(event) {
			return webhook.Registration{}, errors.New("webhook: invalid event name")
		}
	}
	count := s.config.DefaultRetries
	if options.RetryCount != nil {
		count = *options.RetryCount
	}
	if count < 0 || count > 10 || len(options.Secret) > 4096 {
		return webhook.Registration{}, errors.New("webhook: invalid retry count or signing secret")
	}
	header, err := protectedHeaders(options.Headers, s.config.SignatureHeader)
	if err != nil {
		return webhook.Registration{}, err
	}
	secret := options.Secret
	if secret == "" {
		secret = rand.Text() + rand.Text()
	}
	reg := webhook.Registration{
		ID: uuid.New(), URL: address, Events: slices.Clone(events), Secret: secret, Active: true, CreatedAt: time.Now().UTC(),
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.registrations) >= s.config.MaxRegistrations {
		return webhook.Registration{}, errors.New("webhook: registration capacity exceeded")
	}
	s.registrations[reg.ID] = Metadata{reg, count, header}
	s.order = append(s.order, reg.ID)
	return copyRegistration(reg), nil
}

func (s *State) Unregister(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.registrations[id]; !exists {
		return webhook.ErrRegistrationNotFound
	}
	delete(s.registrations, id)
	s.order = slices.DeleteFunc(s.order, func(value string) bool { return value == id })
	return nil
}

func (s *State) List(ctx context.Context) ([]webhook.Registration, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := make([]webhook.Registration, 0, len(s.order))
	for _, id := range s.order {
		result = append(result, copyRegistration(s.registrations[id].Registration))
	}
	return result, nil
}

func (s *State) Matching(event string) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var matches []string
	for _, id := range s.order {
		entry := s.registrations[id].Registration
		if entry.Active && slices.Contains(entry.Events, event) {
			matches = append(matches, id)
		}
	}
	return matches
}

func (s *State) Retries(id string) int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.registrations[id].retries
}

func (s *State) Body(event string, payload any) ([]byte, error) {
	if !validEvent(event) {
		return nil, errors.New("webhook: invalid event name")
	}
	raw, err := json.Marshal(payload)
	if err != nil || len(raw) > s.config.MaxBodyBytes {
		return nil, errors.New("webhook: payload is invalid or too large")
	}
	return raw, nil
}

func (s *State) Post(ctx context.Context, registrationID, attemptID, event, key string, payload []byte) Attempt {
	now := time.Now()
	delivery := webhook.Delivery{ID: attemptID, WebhookID: registrationID, Event: event, Payload: payload, CreatedAt: now.UTC()}
	out := Attempt{Delivery: delivery, Key: key}
	s.mu.RLock()
	reg, present := s.registrations[registrationID]
	s.mu.RUnlock()
	if !present || !reg.Registration.Active || ctx.Err() != nil {
		return out
	}
	headers := reg.headers.Clone()
	headers.Set("Content-Type", "application/json")
	headers.Set("X-Webhook-Event", event)
	headers.Set("X-Webhook-Delivery-Id", key)
	headers.Set(s.config.SignatureHeader, webhook.Sign(payload, []byte(reg.Registration.Secret)))
	budget, cancel := context.WithTimeout(ctx, s.config.Timeout)
	defer cancel()
	status, err := s.sender.Post(budget, reg.Registration.URL, headers, payload)
	out.Status, out.Success, out.DurationMS = status, err == nil && status >= 200 && status < 300, time.Since(now).Milliseconds()
	return out
}

func (s *State) Record(attempt Attempt) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing := s.deliveries[attempt.ID]; existing != nil {
		s.log.Remove(existing)
	}
	// Concurrent requests may finish in a different order than they started.
	// History and eviction follow creation time regardless of finish order.
	position := s.log.Front()
	for position != nil && !attempt.CreatedAt.After(position.Value.(Attempt).CreatedAt) {
		position = position.Next()
	}
	if position == nil {
		s.deliveries[attempt.ID] = s.log.PushBack(attempt)
	} else {
		s.deliveries[attempt.ID] = s.log.InsertBefore(attempt, position)
	}
	if s.log.Len() > s.config.MaxLog {
		delete(s.deliveries, s.log.Remove(s.log.Back()).(Attempt).ID)
	}
}

func (s *State) GetDeliveryLog(ctx context.Context, id string, page webhook.Page) ([]webhook.Delivery, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	skip := max(0, page.Offset)
	limit := 50
	if page.Limit != 0 {
		limit = min(500, max(1, page.Limit))
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := make([]webhook.Delivery, 0)
	for entry := s.log.Front(); entry != nil && len(result) < limit; entry = entry.Next() {
		current := entry.Value.(Attempt).Delivery
		if current.WebhookID != id {
			continue
		}
		if skip > 0 {
			skip--
			continue
		}
		current.Payload = bytes.Clone(current.Payload)
		result = append(result, current)
	}
	return result, nil
}

func (s *State) Original(id string) (Attempt, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entry := s.deliveries[id]
	if entry == nil {
		return Attempt{}, webhook.ErrDeliveryNotFound
	}
	original := entry.Value.(Attempt)
	if _, exists := s.registrations[original.WebhookID]; !exists {
		return Attempt{}, webhook.ErrRegistrationNotFound
	}
	return original, nil
}

func (s *State) Close() {
	if close, ok := s.sender.(interface{ Close() }); ok {
		close.Close()
	}
}

func Pause(ctx context.Context, delay time.Duration) bool {
	if delay == 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

func copyRegistration(reg webhook.Registration) webhook.Registration {
	reg.Events = slices.Clone(reg.Events)
	return reg
}

func validEvent(event string) bool {
	return event != "" && len(event) <= 255 && headerValue(event)
}

func protectedHeaders(headers http.Header, signature string) (http.Header, error) {
	out := make(http.Header)
	size := 0
	for key, values := range headers {
		if !headerName(key) || reserved(key) || strings.EqualFold(key, signature) {
			return nil, errors.New("webhook: invalid or reserved header")
		}
		size += len(key)
		for _, value := range values {
			size += len(value)
			if size > 16<<10 || !headerValue(value) {
				return nil, errors.New("webhook: invalid or oversized header value")
			}
			out.Add(key, value)
		}
	}
	return out, nil
}

func reserved(key string) bool {
	switch strings.ToLower(key) {
	case "content-type", "x-webhook-event", "x-webhook-delivery-id", "host", "connection", "content-length",
		"transfer-encoding", "upgrade", "proxy-authorization", "proxy-connection", "trailer", "te":
		return true
	default:
		return false
	}
}

func headerName(value string) bool {
	if value == "" {
		return false
	}
	for _, char := range value {
		if char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' ||
			strings.ContainsRune("!#$%&'*+-.^_`|~", char) {
			continue
		}
		return false
	}
	return true
}

func headerValue(value string) bool {
	for _, char := range []byte(value) {
		if char < 32 && char != '\t' || char == 127 {
			return false
		}
	}
	return true
}
