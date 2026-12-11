// Package ses submits MIME email through the AWS SES v2 API.
package ses

import (
	"context"
	"errors"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sesv2"
	"github.com/aws/aws-sdk-go-v2/service/sesv2/types"
	smithyhttp "github.com/aws/smithy-go/transport/http"
	"golang.org/x/net/http/httpproxy"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/emailwire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const maxMessageBytes = 40 << 20

var regionPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)+$`)

type Config struct {
	Region      string
	Endpoint    string                  `json:"-"`
	Credentials aws.CredentialsProvider `json:"-"`
	Registry    *bond.Registry          `json:"-"`
}

func (Config) String() string     { return "Amazon SES configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	client      *sesv2.Client
	region      string
	credentials aws.CredentialsProvider
	registry    *bond.Registry
}

func (*Provider) String() string     { return "Amazon SES provider" }
func (p *Provider) GoString() string { return p.String() }

var _ emails.Transport = (*Provider)(nil)

// Open resolves the region and uses the AWS credential chain by default.
func Open(ctx context.Context, config Config) (*Provider, error) {
	if config.Region == "" {
		config.Region = os.Getenv("AWS_SES_REGION")
	}
	if config.Region == "" {
		config.Region = "us-east-1"
	}
	if !regionPattern.MatchString(config.Region) {
		return nil, errors.New("ses: invalid region")
	}
	deployment := strings.TrimRight(os.Getenv("AWS_SES_ENDPOINT"), "/")
	config.Endpoint = strings.TrimRight(config.Endpoint, "/")
	if config.Endpoint == "" {
		config.Endpoint = deployment
	} else if config.Endpoint != deployment && config.Credentials == nil {
		return nil, errors.New("ses: an explicit endpoint requires scoped credentials")
	}
	if config.Endpoint != "" {
		if _, err := vendorwire.New(config.Endpoint, 0, nil); err != nil {
			return nil, errors.New("ses: invalid endpoint")
		}
	}
	proxy := httpproxy.FromEnvironment().ProxyFunc()
	transport := &http.Transport{ForceAttemptHTTP2: true, IdleConnTimeout: 90 * time.Second, TLSHandshakeTimeout: 10 * time.Second,
		Proxy: func(request *http.Request) (*url.URL, error) { return proxy(request.URL) },
	}
	httpClient := &http.Client{Transport: transport, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	// An interrupted delivery can already have been accepted by SES.
	options := []func(*awsconfig.LoadOptions) error{
		awsconfig.WithRegion(config.Region), awsconfig.WithHTTPClient(httpClient),
		awsconfig.WithRetryMaxAttempts(1),
	}
	if config.Credentials != nil {
		options = append(options, awsconfig.WithCredentialsProvider(config.Credentials))
	}
	settings, err := awsconfig.LoadDefaultConfig(ctx, options...)
	if err != nil {
		return nil, errors.New("ses: could not load AWS configuration")
	}
	client := sesv2.NewFromConfig(settings, func(o *sesv2.Options) {
		o.BaseEndpoint = nil
		if config.Endpoint != "" {
			o.BaseEndpoint = aws.String(config.Endpoint)
		}
	})
	return &Provider{client: client, region: config.Region, credentials: settings.Credentials, registry: config.Registry}, nil
}

func (p *Provider) SendMail(ctx context.Context, message emails.Message) (_ emails.Result, err error) {
	defer func() {
		if err != nil {
			p.reportFailure(ctx, err)
		}
	}()
	if err := emailwire.ValidateMIME(message); err != nil {
		return emails.Result{}, err
	}
	var recipients []string
	seen := make(map[string]bool)
	for _, list := range [][]mail.Address{message.To, message.CC, message.BCC} {
		for _, recipient := range list {
			if !seen[recipient.Address] {
				recipients = append(recipients, recipient.Address)
				seen[recipient.Address] = true
			}
		}
	}
	if len(recipients) > 50 {
		return emails.Result{}, errors.New("ses: an email can have at most 50 recipients")
	}
	size := uint64(len(message.Text)) + uint64(len(message.HTML)) + uint64(len(message.Subject))
	for _, part := range message.Attachments {
		size += uint64(len(part.Content))
	}
	if size > maxMessageBytes {
		return emails.Result{}, errors.New("ses: message exceeds the size limit")
	}
	raw, err := emailwire.MIMEMessage(message, "<"+uuid.New()+"@molecule.local>")
	if err != nil {
		return emails.Result{}, err
	}
	if raw.Len() > maxMessageBytes {
		return emails.Result{}, errors.New("ses: message exceeds the size limit")
	}
	// The SDK and this preflight use the same credential cache. Resolve it here
	// so an unavailable credential chain yields actionable setup information.
	credentials, err := p.credentials.Retrieve(ctx)
	if err != nil || !credentials.HasKeys() {
		if ctx.Err() != nil {
			return emails.Result{}, ctx.Err()
		}
		settings := secrets.New(nil)
		if err := settings.Register(SecretDefinitions()...); err != nil {
			return emails.Result{}, err
		}
		return emails.Result{}, settings.NotConfigured("AWS_ACCESS_KEY_ID", "SES email delivery")
	}
	response, err := p.client.SendEmail(ctx, &sesv2.SendEmailInput{
		FromEmailAddress: aws.String(message.From.String()),
		Destination:      &types.Destination{ToAddresses: recipients},
		Content:          &types.EmailContent{Raw: &types.RawMessage{Data: raw.Bytes()}},
	})
	if err != nil {
		return emails.Result{}, requestFailure(ctx, "send", err)
	}
	id := aws.ToString(response.MessageId)
	if id == "" || !emailwire.OneLine(id) {
		return emails.Result{}, errors.New("ses: invalid message ID")
	}
	mailID := id
	if !strings.ContainsRune(id, '@') {
		mailID += "@" + p.region + ".amazonses.com"
	}
	return emails.Result{Accepted: recipients, Rejected: []string{}, MessageID: "<" + mailID + ">", Response: id}, nil
}

func (p *Provider) reportFailure(ctx context.Context, err error) {
	name := "SesError"
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) && upstream.Status >= 300 && upstream.Status < 600 {
		name = "SesHttp" + strconv.Itoa(upstream.Status)
	}
	analytics.TrackBondFailure(ctx, p.registry, analytics.BondFailure{Bond: "emails-ses", Operation: "send", ErrorName: name})
}

func requestFailure(ctx context.Context, operation string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	failure := &vendorwire.Failure{Cause: errors.New("ses: " + operation + " failed")}
	var response *smithyhttp.ResponseError
	if errors.As(err, &response) {
		failure.Status = response.HTTPStatusCode()
	}
	return failure
}
