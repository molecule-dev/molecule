// Package twilio sends SMS through the Twilio Messages API.
package twilio

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	AccountSID, AuthToken, DefaultFrom, MessagingServiceSID string
	BaseURL                                                 string
	Timeout                                                 time.Duration
	Client                                                  httpclient.Client
}

type Provider struct {
	transport vendorwire.Transport
	config    Config
}

var _ sms.Provider = (*Provider)(nil)

var sid = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

type messageResponse struct {
	SID     string          `json:"sid"`
	Status  string          `json:"status"`
	To      string          `json:"to"`
	Updated string          `json:"date_updated"`
	Code    json.RawMessage `json:"error_code"`
}

func New(config Config) (*Provider, error) {
	if config.AccountSID == "" {
		config.AccountSID = os.Getenv("TWILIO_ACCOUNT_SID")
	}
	if config.AuthToken == "" {
		config.AuthToken = os.Getenv("TWILIO_AUTH_TOKEN")
	}
	if config.DefaultFrom == "" {
		config.DefaultFrom = os.Getenv("TWILIO_FROM_NUMBER")
	}
	if config.MessagingServiceSID == "" {
		config.MessagingServiceSID = os.Getenv("TWILIO_MESSAGING_SERVICE_SID")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.twilio.com"
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{transport: transport, config: config}, nil
}

func (p *Provider) Send(ctx context.Context, to, message string, options sms.Options) (sms.Result, error) {
	if err := sms.Validate(to, message, options); err != nil {
		return sms.Result{}, err
	}
	from := options.From
	if from == "" {
		from = p.config.DefaultFrom
	}
	if from == "" && p.config.MessagingServiceSID == "" {
		return sms.Result{}, sms.ErrSenderRequired
	}
	if from != "" {
		if err := sms.Validate(to, message, sms.Options{From: from}); err != nil {
			return sms.Result{}, err
		}
	}
	values := url.Values{"To": {to}, "Body": {message}}
	if from != "" {
		values.Set("From", from)
	}
	if p.config.MessagingServiceSID != "" {
		if !sid.MatchString(p.config.MessagingServiceSID) {
			return sms.Result{}, sms.ErrInvalid
		}
		values.Set("MessagingServiceSid", p.config.MessagingServiceSID)
	}
	if !options.ScheduledAt.IsZero() {
		if p.config.MessagingServiceSID == "" {
			return sms.Result{}, errors.New("sms twilio: scheduled messages require a messaging service SID")
		}
		values.Set("SendAt", options.ScheduledAt.UTC().Format("2006-01-02T15:04:05.000Z"))
		values.Set("ScheduleType", "fixed")
	}
	if options.CallbackURL != "" {
		values.Set("StatusCallback", options.CallbackURL)
	}
	remote, err := p.request(ctx, http.MethodPost, "/Messages.json", values)
	if err != nil {
		return sms.Result{}, err
	}
	if remote.SID == "" {
		return sms.Result{}, errors.New("sms twilio: response omitted the message identifier")
	}
	if remote.To == "" {
		remote.To = to
	}
	return sms.Result{ID: remote.SID, To: remote.To, Status: normalize(remote.Status)}, nil
}

func (p *Provider) SendBulk(ctx context.Context, messages []sms.Message) sms.BatchResult {
	return sms.SendBulk(ctx, p, messages)
}

func (p *Provider) GetStatus(ctx context.Context, id string) (sms.Delivery, error) {
	if !sid.MatchString(id) {
		return sms.Delivery{}, sms.ErrInvalid
	}
	remote, err := p.request(ctx, http.MethodGet, "/Messages/"+id+".json", nil)
	if err != nil {
		return sms.Delivery{}, err
	}
	if remote.SID == "" {
		return sms.Delivery{}, errors.New("sms twilio: response omitted the message identifier")
	}
	result := sms.Delivery{ID: remote.SID, Status: normalize(remote.Status)}
	if result.Status == sms.Delivered && remote.Updated != "" {
		result.DeliveredAt, _ = http.ParseTime(remote.Updated)
	}
	var code int
	if err := json.Unmarshal(remote.Code, &code); err == nil && code > 0 {
		result.Error = "Twilio error " + strconv.Itoa(code)
	}
	return result, nil
}

func (p *Provider) request(ctx context.Context, method, suffix string, values url.Values) (messageResponse, error) {
	if !sid.MatchString(p.config.AccountSID) || p.config.AuthToken == "" {
		return messageResponse{}, errors.New("sms twilio: account SID and auth token are required")
	}
	headers := http.Header{"Accept": {"application/json"}, "Authorization": {
		"Basic " + base64.StdEncoding.EncodeToString([]byte(p.config.AccountSID+":"+p.config.AuthToken)),
	}}
	request := httpclient.Request{Method: method, URL: "/2010-04-01/Accounts/" + p.config.AccountSID + suffix, Header: headers}
	if values != nil {
		headers.Set("Content-Type", "application/x-www-form-urlencoded")
		request.Body = values.Encode()
	}
	response, err := p.transport.Do(ctx, request)
	if err != nil {
		return messageResponse{}, err
	}
	var result messageResponse
	if err := json.Unmarshal(response.Body, &result); err != nil {
		return messageResponse{}, fmt.Errorf("sms twilio: invalid message response (HTTP %d)", response.Status)
	}
	return result, nil
}

func normalize(value string) sms.Status {
	switch value {
	case "sending", "sent":
		return sms.Sent
	case "delivered", "read":
		return sms.Delivered
	case "failed", "undelivered", "canceled":
		return sms.Failed
	default:
		return sms.Queued
	}
}
