package jsonwebtoken

import (
	"context"
	"time"

	native "github.com/golang-jwt/jwt/v5"
	"github.com/molecule-dev/molecule/go/core/jwt"
)

const maxSessionBytes = 4096

// SessionProvider uses the same signing keys for device-bound sessions and generic claims.
type SessionProvider struct {
	provider *Provider
}

var _ jwt.Provider = (*SessionProvider)(nil)
var _ jwt.ClaimsProviderSource = (*SessionProvider)(nil)

func (p *Provider) Sessions() *SessionProvider { return &SessionProvider{provider: p} }

func (p *SessionProvider) ClaimsProvider() jwt.ClaimsProvider { return p.provider }

func (p *SessionProvider) Sign(claims jwt.Claims) (string, error) {
	if claims.UserID == "" || claims.DeviceID == "" || claims.IssuedAt.IsZero() || !claims.ExpiresAt.After(claims.IssuedAt) {
		return "", ErrClaims
	}
	payload := jwt.Payload{"userId": claims.UserID, "deviceId": claims.DeviceID, "iat": claims.IssuedAt.Unix(), "exp": claims.ExpiresAt.Unix()}
	if authorization := claims.Authorization; authorization != nil {
		payload["isAdmin"], payload["role"] = authorization.IsAdmin, authorization.Role
		payload["roles"], payload["permissions"] = authorization.Roles, authorization.Permissions
	}
	signed, err := p.provider.Sign(payload)
	if err != nil {
		return "", err
	}
	if len(signed) > maxSessionBytes {
		return "", ErrClaims
	}
	return signed, nil
}

func (p *SessionProvider) Verify(token string, now time.Time) (jwt.Claims, error) {
	if p.provider == nil || len(token) > maxSessionBytes {
		return jwt.Claims{}, ErrToken
	}
	provider := *p.provider
	provider.clock = func() time.Time { return now }
	decoded, err := provider.VerifyToken(context.Background(), token, jwt.VerifyOptions{})
	if err != nil {
		return jwt.Claims{}, err
	}
	claims := native.MapClaims(decoded.Payload)
	userID, _ := claims["userId"].(string)
	deviceID, _ := claims["deviceId"].(string)
	issued, issuedErr := claims.GetIssuedAt()
	expiration, expirationErr := claims.GetExpirationTime()
	if userID == "" || deviceID == "" || issued == nil || issuedErr != nil || expiration == nil || expirationErr != nil {
		return jwt.Claims{}, ErrClaims
	}
	return jwt.Claims{UserID: userID, DeviceID: deviceID, IssuedAt: issued.Time, ExpiresAt: expiration.Time,
		Authorization: jwt.AuthorizationFromVerifiedPayload(decoded.Payload)}, nil
}
