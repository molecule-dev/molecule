// Package amazon implements Amazon Translate with the AWS default credential chain.
package amazon

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/translate"
	"github.com/aws/aws-sdk-go-v2/service/translate/types"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
)

// Config sets the AWS region, endpoint, or an explicit credential provider.
type Config struct {
	Region      string
	Endpoint    string                  `json:"-"`
	Credentials aws.CredentialsProvider `json:"-"`
}

func (Config) String() string     { return "Amazon Translate configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	client *translate.Client
	sent   atomic.Int64
}

func (*Provider) String() string     { return "Amazon Translate provider" }
func (p *Provider) GoString() string { return p.String() }

var _ translation.Provider = (*Provider)(nil)

// SecretDefinitions describes shared AWS credentials and the Translate region.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "AWS_ACCESS_KEY_ID", Description: "AWS access key for the configured translation deployment", HelpURL: "https://console.aws.amazon.com/iam/"},
		{Key: "AWS_SECRET_ACCESS_KEY", Description: "Secret for the AWS access key", HelpURL: "https://console.aws.amazon.com/iam/"},
		{Key: "AWS_TRANSLATE_REGION", Description: "AWS region for Translate and Comprehend language detection", Required: new(false), Example: "us-east-1", Default: new("us-east-1")},
	}
}

// Open resolves the region and prepares the AWS client.
func Open(ctx context.Context, config Config) (*Provider, error) {
	if config.Region == "" {
		config.Region = os.Getenv("AWS_TRANSLATE_REGION")
	}
	if config.Region == "" {
		config.Region = os.Getenv("AWS_REGION")
	}
	if config.Region == "" {
		config.Region = "us-east-1"
	}
	deploymentEndpoint := os.Getenv("AWS_TRANSLATE_ENDPOINT")
	if config.Endpoint == "" {
		config.Endpoint = deploymentEndpoint
	} else if config.Endpoint != deploymentEndpoint && config.Credentials == nil {
		return nil, errors.New("amazon translation: an explicit endpoint requires scoped credentials")
	}
	if config.Endpoint != "" && !secureEndpoint(config.Endpoint) {
		return nil, errors.New("amazon translation: invalid HTTPS endpoint")
	}
	clientHTTP := &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	options := []func(*awsconfig.LoadOptions) error{awsconfig.WithRegion(config.Region), awsconfig.WithHTTPClient(clientHTTP)}
	if config.Credentials != nil {
		options = append(options, awsconfig.WithCredentialsProvider(config.Credentials))
	}
	settings, err := awsconfig.LoadDefaultConfig(ctx, options...)
	if err != nil {
		return nil, errors.New("amazon translation: AWS configuration could not be loaded")
	}
	client := translate.NewFromConfig(settings, func(options *translate.Options) {
		if config.Endpoint != "" {
			options.BaseEndpoint = aws.String(config.Endpoint)
		}
	})
	return &Provider{client: client}, nil
}

func secureEndpoint(raw string) bool {
	endpoint, err := url.Parse(raw)
	if err != nil || endpoint.Hostname() == "" || endpoint.User != nil || endpoint.RawQuery != "" || endpoint.ForceQuery || endpoint.Fragment != "" {
		return false
	}
	host := endpoint.Hostname()
	ip := net.ParseIP(host)
	return endpoint.Scheme == "https" || endpoint.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback())
}

func (*Provider) Name() string { return "amazon" }

func (p *Provider) Translate(ctx context.Context, request translation.Request) (translation.Result, error) {
	result := translation.Result{Translations: make([]translation.Text, 0, len(request.Texts))}
	if len(request.Texts) == 0 {
		return result, ctx.Err()
	}
	if p.client == nil || strings.TrimSpace(request.TargetLang) == "" {
		return translation.Result{}, errors.New("amazon translation: a configured provider and target language are required")
	}
	request.TagHandling = ""
	masker, err := translatewire.NewMasker(request, "amazon")
	if err != nil {
		return translation.Result{}, err
	}
	inputs := make([]translatewire.Masked, 0, len(request.Texts))
	for _, text := range request.Texts {
		if text == "" || len(text) > 10_000 {
			return translation.Result{}, errors.New("amazon translation: each text must contain 1 to 10000 bytes")
		}
		masked, err := masker.Mask(text)
		if err != nil {
			return translation.Result{}, err
		}
		if len(masked.Wire) > 10_000 {
			return translation.Result{}, errors.New("amazon translation: protected text exceeds 10000 bytes")
		}
		inputs = append(inputs, masked)
	}
	language := request.SourceLang
	if language == "" {
		language = "auto"
	}
	input := translate.TranslateTextInput{SourceLanguageCode: aws.String(language), TargetLanguageCode: aws.String(request.TargetLang)}
	switch request.Formality {
	case "more", "prefer_more":
		input.Settings = &types.TranslationSettings{Formality: types.FormalityFormal}
	case "less", "prefer_less":
		input.Settings = &types.TranslationSettings{Formality: types.FormalityInformal}
	}
	if request.GlossaryID != "" {
		input.TerminologyNames = []string{request.GlossaryID}
	}
	for _, masked := range inputs {
		input.Text = aws.String(masked.Wire)
		data, err := p.client.TranslateText(ctx, &input)
		if err != nil {
			return translation.Result{}, safeError(ctx, err)
		}
		p.sent.Add(masked.Units)
		text, err := masker.Restore(aws.ToString(data.TranslatedText), masked)
		if err != nil {
			return translation.Result{}, err
		}
		source := aws.ToString(data.SourceLanguageCode)
		if source == "" {
			source = request.SourceLang
		}
		result.Translations = append(result.Translations, translation.Text{Text: text, DetectedSourceLang: source})
	}
	return result, nil
}

func (p *Provider) Languages(ctx context.Context, _ translation.LanguageType) ([]translation.Language, error) {
	if p.client == nil {
		return nil, errors.New("amazon translation: configure a provider first")
	}
	pager := translate.NewListLanguagesPaginator(p.client, &translate.ListLanguagesInput{DisplayLanguageCode: types.DisplayLanguageCodeEn}, func(options *translate.ListLanguagesPaginatorOptions) {
		options.StopOnDuplicateToken = true
	})
	result := make([]translation.Language, 0)
	for pager.HasMorePages() {
		page, err := pager.NextPage(ctx)
		if err != nil {
			return nil, safeError(ctx, err)
		}
		for _, row := range page.Languages {
			code, name := aws.ToString(row.LanguageCode), aws.ToString(row.LanguageName)
			if name == "" {
				name = code
			}
			result = append(result, translation.Language{Code: code, Name: name})
		}
	}
	return result, nil
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	return translation.Usage{Count: p.sent.Load()}, ctx.Err()
}

func safeError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var failure smithy.APIError
	if errors.As(err, &failure) {
		switch failure.ErrorCode() {
		case "AccessDeniedException", "UnrecognizedClientException", "InvalidSignatureException":
			return errors.New("amazon translation: AWS denied the request")
		case "TooManyRequestsException", "ThrottlingException", "LimitExceededException":
			return translation.ErrQuota
		}
	}
	return errors.New("amazon translation: upstream request failed")
}
