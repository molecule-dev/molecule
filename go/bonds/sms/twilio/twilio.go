// Package twilio sends SMS through the Twilio Messages API.
package twilio

import (
	"cmp"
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
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL = "https://api.twilio.com"
	accountName    = "TWILIO_ACCOUNT_SID"
	tokenName      = "TWILIO_AUTH_TOKEN"
	senderName     = "TWILIO_FROM_NUMBER"
)

type Config struct {
	AccountSID                                string `json:"-"`
	AuthToken                                 string `json:"-"`
	DefaultFrom, MessagingServiceSID, BaseURL string
	Timeout                                   time.Duration
	Client                                    httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Twilio SMS configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	transport vendorwire.Transport
	config    Config
	secrets   *secrets.Service
}

func (*Provider) String() string     { return "Twilio SMS provider" }
func (p *Provider) GoString() string { return p.String() }

var _ sms.Provider = (*Provider)(nil)

var sid = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

type messageResponse struct {
	SID          string          `json:"sid"`
	Status       string          `json:"status"`
	To           string          `json:"to"`
	Updated      string          `json:"date_updated"`
	Code         json.RawMessage `json:"error_code"`
	ErrorMessage string          `json:"error_message"`
}

func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: accountName, Required: &required, HelpURL: "https://console.twilio.com/", Example: "AC...",
			Description: "Twilio account SID — Copy the Account SID from the Twilio Console dashboard."},
		{Key: tokenName, Required: &required, HelpURL: "https://console.twilio.com/",
			Description: "Twilio auth token — Copy the Auth Token from the Twilio Console dashboard."},
		{Key: senderName, Required: &required, HelpURL: "https://console.twilio.com/us1/develop/phone-numbers/manage/incoming", Example: "+15551234567",
			Description: "Twilio from number — Buy or verify a phone number in Twilio and use it in E.164 format."},
	}
}

func New(config Config) (*Provider, error) {
	config.BaseURL = strings.TrimRight(cmp.Or(config.BaseURL, DefaultBaseURL), "/")
	if config.Client == nil && config.BaseURL == DefaultBaseURL {
		config.AccountSID = cmp.Or(config.AccountSID, os.Getenv(accountName))
		config.AuthToken = cmp.Or(config.AuthToken, os.Getenv(tokenName))
		config.DefaultFrom = cmp.Or(config.DefaultFrom, os.Getenv(senderName))
		config.MessagingServiceSID = cmp.Or(config.MessagingServiceSID, os.Getenv("TWILIO_MESSAGING_SERVICE_SID"))
	}
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	service := secrets.New(nil)
	if err := service.Register(SecretDefinitions()...); err != nil {
		return nil, err
	}
	return &Provider{transport: transport, config: config, secrets: service}, nil
}

func (p *Provider) Send(ctx context.Context, to, message string, options sms.Options) (sms.Result, error) {
	if err := sms.Validate(to, message, options); err != nil {
		return sms.Result{}, err
	}
	if err := p.validateCredentials(); err != nil {
		return sms.Result{}, err
	}
	from := options.From
	if from == "" {
		from = p.config.DefaultFrom
	}
	if from == "" && p.config.MessagingServiceSID == "" {
		return sms.Result{}, errors.Join(sms.ErrSenderRequired, p.secrets.NotConfigured(senderName, "SMS delivery"))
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
			return sms.Result{}, fmt.Errorf("%w: twilio scheduled messages require a messaging service SID", sms.ErrScheduling)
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
		stamp, err := time.Parse(time.RFC1123Z, remote.Updated)
		if err != nil {
			stamp, err = time.Parse(time.RFC3339Nano, remote.Updated)
		}
		if err != nil {
			stamp, err = http.ParseTime(remote.Updated)
		}
		if err == nil && !stamp.IsZero() {
			result.DeliveredAt = stamp.UTC()
		}
	}
	message := strings.TrimSpace(remote.ErrorMessage)
	if len(message) <= 2048 {
		for _, value := range []string{p.config.AuthToken, p.config.AccountSID, p.config.DefaultFrom, p.config.MessagingServiceSID} {
			if value != "" {
				message = strings.ReplaceAll(message, value, "[redacted]")
			}
		}
		result.Error = message
	}
	if result.Error == "" {
		var code int
		if err := json.Unmarshal(remote.Code, &code); err == nil && code > 0 {
			result.Error = "Twilio error " + strconv.Itoa(code)
		}
	}
	return result, nil
}

func (p *Provider) validateCredentials() error {
	if p.config.AccountSID == "" {
		return p.secrets.NotConfigured(accountName, "SMS delivery")
	}
	if !sid.MatchString(p.config.AccountSID) {
		return errors.New("sms twilio: invalid account SID")
	}
	if p.config.AuthToken == "" {
		return p.secrets.NotConfigured(tokenName, "SMS delivery")
	}
	return nil
}

func (p *Provider) request(ctx context.Context, method, suffix string, values url.Values) (messageResponse, error) {
	if err := p.validateCredentials(); err != nil {
		return messageResponse{}, err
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
