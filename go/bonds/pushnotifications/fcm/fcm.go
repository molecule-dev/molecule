// Package fcm implements Firebase Cloud Messaging (FCM HTTP v1) native push delivery.
package fcm

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	defaultTokenURI       = "https://oauth2.googleapis.com/token"
	defaultFCMBaseURL     = "https://fcm.googleapis.com"
	fcmScope              = "https://www.googleapis.com/auth/firebase.messaging"
	tokenRefreshSkew      = 60 * time.Second
	maxResponseBodyBytes  = 1 << 20
	jwtGrantType          = "urn:ietf:params:oauth:grant-type:jwt-bearer"
	bondName              = "push-notifications-fcm"
	defaultTimeoutSeconds = 30
)

// ServiceAccount matches the Firebase Admin service-account JSON schema.
type ServiceAccount struct {
	ProjectID   string `json:"project_id"`
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
	TokenURI    string `json:"token_uri,omitempty"`
}

// Config configures the FCM HTTP v1 native push provider.
type Config struct {
	ServiceAccountJSON string
	ProjectID          string
	ClientEmail        string
	PrivateKey         string
	TokenURI           string
	EndpointBaseURL    string
	HTTPClient         *http.Client
	Registry           *bond.Registry
	Now                func() time.Time
}

// PushError is returned when FCM OAuth2 token exchange or message delivery fails.
// Dead/unregistered device tokens normalize StatusCode to 410 so callers prune
// stale tokens with pushnotifications.Gone(err).
type PushError struct {
	Message      string
	StatusCode   int
	FCMErrorCode string
	Body         string
}

func (e *PushError) Error() string       { return e.Message }
func (e *PushError) HTTPStatusCode() int { return e.StatusCode }

// SecretDefinitions describes the Firebase service-account environment variables.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		{
			Key:         "FCM_SERVICE_ACCOUNT_JSON",
			Description: "Firebase service account JSON — Full JSON string of a Firebase Admin service account key (alternative to setting FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY separately).",
			Required:    &optional,
		},
		{
			Key:         "FCM_PROJECT_ID",
			Description: "Firebase project ID — Project ID from Firebase Console (used with FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY).",
			Required:    &optional,
		},
		{
			Key:         "FCM_CLIENT_EMAIL",
			Description: "Firebase service account email — Client email from the Firebase service account key.",
			Required:    &optional,
			Example:     "firebase-adminsdk@your-project.iam.gserviceaccount.com",
		},
		{
			Key:         "FCM_PRIVATE_KEY",
			Description: "Firebase service account private key — PEM-encoded RSA private key from the Firebase service account JSON (literal \\n escapes are supported).",
			Required:    &optional,
		},
	}
}

type resolvedCredentials struct {
	projectID       string
	clientEmail     string
	privateKey      string
	tokenURI        string
	endpointBaseURL string
	httpClient      *http.Client
	registry        *bond.Registry
	now             func() time.Time
}

type cachedToken struct {
	accessToken string
	expiresAt   time.Time
}

type tokenCall struct {
	done  chan struct{}
	token string
	err   error
}

// Provider implements pushnotifications.NativeProvider for FCM HTTP v1.
type Provider struct {
	mu       sync.Mutex
	creds    *resolvedCredentials
	cache    *cachedToken
	inFlight *tokenCall
	baseCfg  *Config
}

// New creates a new FCM HTTP v1 native push provider.
func New(config *Config) (*Provider, error) {
	p := &Provider{}
	if config != nil {
		cp := *config
		p.baseCfg = &cp
		if err := p.Configure(config); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func (p *Provider) Platform() pushnotifications.NativePlatform {
	return pushnotifications.PlatformFCM
}

// Configure sets explicit credentials or falls back to environment variables.
func (p *Provider) Configure(config *Config) error {
	resolved, err := resolveCredentials(config)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.creds = resolved
	p.cache = nil
	p.inFlight = nil
	if config != nil {
		cp := *config
		p.baseCfg = &cp
	}
	return nil
}

// ClearTokenCache invalidates any cached OAuth2 access token.
func (p *Provider) ClearTokenCache() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cache = nil
	p.inFlight = nil
}

func resolveCredentials(config *Config) (*resolvedCredentials, error) {
	var cfg Config
	if config != nil {
		cfg = *config
	}

	rawJSON := cfg.ServiceAccountJSON
	if rawJSON == "" && cfg.HTTPClient == nil && cfg.ProjectID == "" && cfg.ClientEmail == "" && cfg.PrivateKey == "" {
		rawJSON = os.Getenv("FCM_SERVICE_ACCOUNT_JSON")
	} else if rawJSON == "" && cfg.ProjectID == "" && cfg.ClientEmail == "" && cfg.PrivateKey == "" {
		rawJSON = os.Getenv("FCM_SERVICE_ACCOUNT_JSON")
	}

	var parsed ServiceAccount
	if strings.TrimSpace(rawJSON) != "" {
		if err := json.Unmarshal([]byte(rawJSON), &parsed); err != nil {
			return nil, fmt.Errorf("Invalid FCM_SERVICE_ACCOUNT_JSON: %w", err)
		}
	}

	projectID := firstNonEmpty(cfg.ProjectID, parsed.ProjectID, os.Getenv("FCM_PROJECT_ID"))
	clientEmail := firstNonEmpty(cfg.ClientEmail, parsed.ClientEmail, os.Getenv("FCM_CLIENT_EMAIL"))
	rawKey := firstNonEmpty(cfg.PrivateKey, parsed.PrivateKey, os.Getenv("FCM_PRIVATE_KEY"))
	if projectID == "" || clientEmail == "" || rawKey == "" {
		return nil, nil
	}

	tokenURI := firstNonEmpty(cfg.TokenURI, parsed.TokenURI, defaultTokenURI)
	baseURL := strings.TrimRight(firstNonEmpty(cfg.EndpointBaseURL, defaultFCMBaseURL), "/")
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: defaultTimeoutSeconds * time.Second}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	return &resolvedCredentials{
		projectID:       projectID,
		clientEmail:     clientEmail,
		privateKey:      strings.ReplaceAll(rawKey, `\n`, "\n"),
		tokenURI:        tokenURI,
		endpointBaseURL: baseURL,
		httpClient:      client,
		registry:        cfg.Registry,
		now:             nowFn,
	}, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func parseRSAPrivateKey(pemText string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		return nil, errors.New("fcm: invalid PEM private key")
	}
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		rsaKey, ok := key.(*rsa.PrivateKey)
		if !ok {
			return nil, errors.New("fcm: private key is not RSA")
		}
		return rsaKey, nil
	}
	if rsaKey, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return rsaKey, nil
	}
	return nil, errors.New("fcm: failed to parse RSA private key")
}

// BuildServiceAccountJWT creates an RS256-signed OAuth2 JWT assertion for Google's token endpoint.
func BuildServiceAccountJWT(clientEmail, privateKeyPEM, tokenURI string, nowSec int64) (string, error) {
	if tokenURI == "" {
		tokenURI = defaultTokenURI
	}
	if nowSec == 0 {
		nowSec = time.Now().Unix()
	}
	headerBytes, err := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT"})
	if err != nil {
		return "", err
	}
	claimsBytes, err := json.Marshal(map[string]any{
		"iss":   clientEmail,
		"sub":   clientEmail,
		"scope": fcmScope,
		"aud":   tokenURI,
		"iat":   nowSec,
		"exp":   nowSec + 3600,
	})
	if err != nil {
		return "", err
	}
	unsigned := base64.RawURLEncoding.EncodeToString(headerBytes) + "." + base64.RawURLEncoding.EncodeToString(claimsBytes)
	rsaKey, err := parseRSAPrivateKey(strings.ReplaceAll(privateKeyPEM, `\n`, "\n"))
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256([]byte(unsigned))
	sig, err := rsa.SignPKCS1v15(rand.Reader, rsaKey, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return unsigned + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// BuildFCMMessage converts a Molecule push payload and options into the FCM HTTP v1 envelope.
func BuildFCMMessage(token string, payload pushnotifications.Payload, options *pushnotifications.Options, nowSec int64) map[string]any {
	if nowSec == 0 {
		nowSec = time.Now().Unix()
	}
	message := map[string]any{"token": token}
	opts := payload.Options
	silent := opts != nil && opts.Silent != nil && *opts.Silent

	if !silent {
		notification := map[string]string{"title": payload.Title}
		if opts != nil {
			if opts.Body != "" {
				notification["body"] = opts.Body
			}
			if opts.Image != "" {
				notification["image"] = opts.Image
			}
		}
		message["notification"] = notification
	}

	if opts != nil && len(opts.Data) > 0 {
		data := make(map[string]string, len(opts.Data))
		for k, v := range opts.Data {
			if v == nil {
				data[k] = "null"
				continue
			}
			if s, ok := v.(string); ok {
				data[k] = s
			} else if raw, err := json.Marshal(v); err == nil {
				data[k] = string(raw)
			}
		}
		if len(data) > 0 {
			message["data"] = data
		}
	}

	android := map[string]any{}
	if options != nil {
		if options.Urgency != "" {
			if options.Urgency == pushnotifications.High {
				android["priority"] = "high"
			} else {
				android["priority"] = "normal"
			}
		}
		if options.TTL != nil {
			ttl := max(*options.TTL, 0)
			android["ttl"] = fmt.Sprintf("%ds", ttl)
		}
		if options.Topic != "" {
			android["collapse_key"] = options.Topic
		}
	}
	androidNotif := map[string]string{}
	if opts != nil {
		if opts.Tag != "" {
			androidNotif["tag"] = opts.Tag
		}
		if opts.Icon != "" {
			androidNotif["icon"] = opts.Icon
		}
	}
	if len(androidNotif) > 0 {
		android["notification"] = androidNotif
	}
	if len(android) > 0 {
		message["android"] = android
	}

	apnsHeaders := map[string]string{}
	if options != nil {
		if options.Urgency != "" {
			if options.Urgency == pushnotifications.High {
				apnsHeaders["apns-priority"] = "10"
			} else {
				apnsHeaders["apns-priority"] = "5"
			}
		}
		if options.TTL != nil {
			ttl := int64(max(*options.TTL, 0))
			apnsHeaders["apns-expiration"] = strconv.FormatInt(nowSec+ttl, 10)
		}
		if options.Topic != "" {
			apnsHeaders["apns-collapse-id"] = options.Topic
		}
	}
	aps := map[string]any{}
	if silent {
		aps["content-available"] = 1
	}
	if opts != nil && opts.Badge != "" && isAllDigits(opts.Badge) {
		if n, err := strconv.Atoi(opts.Badge); err == nil {
			aps["badge"] = n
		}
	}
	apns := map[string]any{}
	if len(apnsHeaders) > 0 {
		apns["headers"] = apnsHeaders
	}
	if len(aps) > 0 {
		apns["payload"] = map[string]any{"aps": aps}
	}
	if len(apns) > 0 {
		message["apns"] = apns
	}

	return map[string]any{"message": message}
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func parseFCMError(body string) (code, status, message string) {
	var parsed struct {
		Error struct {
			Message string `json:"message"`
			Status  string `json:"status"`
			Details []struct {
				ErrorCode string `json:"errorCode"`
			} `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		return "", "", ""
	}
	for _, d := range parsed.Error.Details {
		if d.ErrorCode != "" {
			code = d.ErrorCode
			break
		}
	}
	return code, parsed.Error.Status, parsed.Error.Message
}

func (p *Provider) requireCredentials() (*resolvedCredentials, error) {
	p.mu.Lock()
	creds := p.creds
	cfg := p.baseCfg
	p.mu.Unlock()
	if creds != nil {
		return creds, nil
	}
	if err := p.Configure(cfg); err != nil {
		return nil, err
	}
	p.mu.Lock()
	creds = p.creds
	p.mu.Unlock()
	if creds == nil {
		return nil, errors.New("FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY.")
	}
	return creds, nil
}

func (p *Provider) getAccessToken(ctx context.Context, creds *resolvedCredentials) (string, error) {
	p.mu.Lock()
	now := creds.now()
	if p.cache != nil && now.Before(p.cache.expiresAt.Add(-tokenRefreshSkew)) {
		tok := p.cache.accessToken
		p.mu.Unlock()
		return tok, nil
	}
	if p.inFlight != nil {
		call := p.inFlight
		p.mu.Unlock()
		select {
		case <-call.done:
			return call.token, call.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	call := &tokenCall{done: make(chan struct{})}
	p.inFlight = call
	p.mu.Unlock()

	tok, exp, err := exchangeAccessToken(ctx, creds)

	p.mu.Lock()
	if err == nil {
		p.cache = &cachedToken{accessToken: tok, expiresAt: exp}
	}
	call.token = tok
	call.err = err
	if p.inFlight == call {
		p.inFlight = nil
	}
	close(call.done)
	p.mu.Unlock()
	return tok, err
}

func exchangeAccessToken(ctx context.Context, creds *resolvedCredentials) (string, time.Time, error) {
	now := creds.now()
	assertion, err := BuildServiceAccountJWT(creds.clientEmail, creds.privateKey, creds.tokenURI, now.Unix())
	if err != nil {
		return "", time.Time{}, err
	}
	form := url.Values{
		"grant_type": {jwtGrantType},
		"assertion":  {assertion},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, creds.tokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return "", time.Time{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := creds.httpClient.Do(req)
	if err != nil {
		return "", time.Time{}, err
	}
	defer resp.Body.Close()
	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBodyBytes))
	if err != nil {
		return "", time.Time{}, err
	}
	body := string(bodyBytes)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", time.Time{}, &PushError{
			Message:    fmt.Sprintf("FCM OAuth2 token exchange failed (%d): %s", resp.StatusCode, body),
			StatusCode: resp.StatusCode,
			Body:       body,
		}
	}
	var data struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.Unmarshal(bodyBytes, &data); err != nil {
		return "", time.Time{}, &PushError{
			Message:    fmt.Sprintf("FCM OAuth2 token response invalid JSON: %v", err),
			StatusCode: resp.StatusCode,
			Body:       body,
		}
	}
	if data.AccessToken == "" {
		return "", time.Time{}, &PushError{
			Message:    "FCM OAuth2 token response missing access_token.",
			StatusCode: resp.StatusCode,
			Body:       body,
		}
	}
	expiresIn := data.ExpiresIn
	if expiresIn <= 0 {
		expiresIn = 3600
	}
	return data.AccessToken, now.Add(time.Duration(expiresIn) * time.Second), nil
}

// Send delivers a single push notification to an FCM device registration token.
func (p *Provider) Send(ctx context.Context, token string, payload pushnotifications.Payload, options *pushnotifications.Options) (pushnotifications.Result, error) {
	creds, err := p.requireCredentials()
	if err != nil {
		return pushnotifications.Result{}, err
	}
	res, err := p.sendWithCreds(ctx, creds, token, payload, options)
	if err != nil {
		if creds.registry != nil {
			analytics.TrackBondFailure(ctx, creds.registry, analytics.BondFailure{
				Bond:      bondName,
				Operation: "send",
				Cause:     err,
			})
		}
		return pushnotifications.Result{}, err
	}
	return res, nil
}

func (p *Provider) sendWithCreds(ctx context.Context, creds *resolvedCredentials, token string, payload pushnotifications.Payload, options *pushnotifications.Options) (pushnotifications.Result, error) {
	accessToken, err := p.getAccessToken(ctx, creds)
	if err != nil {
		return pushnotifications.Result{}, err
	}
	envelope := BuildFCMMessage(token, payload, options, creds.now().Unix())
	rawBody, err := json.Marshal(envelope)
	if err != nil {
		return pushnotifications.Result{}, err
	}
	endpoint := fmt.Sprintf("%s/v1/projects/%s/messages:send", creds.endpointBaseURL, url.PathEscape(creds.projectID))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return pushnotifications.Result{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := creds.httpClient.Do(req)
	if err != nil {
		return pushnotifications.Result{}, err
	}
	defer resp.Body.Close()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBodyBytes))
	if err != nil {
		return pushnotifications.Result{}, err
	}
	body := string(bodyBytes)
	headers := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = strings.Join(vals, ", ")
		}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		code, status, msg := parseFCMError(body)
		isGone := code == "UNREGISTERED" || status == "NOT_FOUND" || resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone
		statusCode := resp.StatusCode
		if isGone {
			statusCode = http.StatusGone
		}
		fcmCode := code
		if fcmCode == "" {
			fcmCode = status
		}
		errMsg := fmt.Sprintf("FCM send failed with status %d", resp.StatusCode)
		if msg != "" {
			label := code
			if label == "" {
				label = strconv.Itoa(resp.StatusCode)
			}
			errMsg = fmt.Sprintf("FCM send failed (%s): %s", label, msg)
		}
		return pushnotifications.Result{}, &PushError{
			Message:      errMsg,
			StatusCode:   statusCode,
			FCMErrorCode: fcmCode,
			Body:         body,
		}
	}

	return pushnotifications.Result{
		StatusCode: resp.StatusCode,
		Headers:    headers,
		Body:       body,
	}, nil
}

// SendMany delivers a notification to multiple FCM tokens in parallel, preserving order.
func (p *Provider) SendMany(ctx context.Context, tokens []string, payload pushnotifications.Payload, options *pushnotifications.Options) []pushnotifications.NativeBatchResult {
	results := make([]pushnotifications.NativeBatchResult, len(tokens))
	var wg sync.WaitGroup
	for i, token := range tokens {
		wg.Go(func() {
			res, err := p.Send(ctx, token, payload, options)
			out := pushnotifications.NativeBatchResult{Token: token, Error: err}
			if err == nil {
				out.Result = &res
			}
			results[i] = out
		})
	}
	wg.Wait()
	return results
}
