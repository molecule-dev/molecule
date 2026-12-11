package microsoft

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/core/analytics"
)

const personalTenant = "9188040d-6c67-4c5b-b112-36a304b66dad"

var (
	ErrIdentity = errors.New("Microsoft OAuth: the ID token could not be verified")
	tenantGUID  = regexp.MustCompile(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

type IDTokenClaims struct {
	Subject           string          `json:"sub"`
	Issuer            string          `json:"iss"`
	Audience          string          `json:"aud"`
	ExpiresAt         int64           `json:"exp"`
	IssuedAt          int64           `json:"iat"`
	Email             string          `json:"email,omitempty"`
	PreferredUsername string          `json:"preferred_username,omitempty"`
	Name              string          `json:"name,omitempty"`
	TenantID          string          `json:"tid"`
	ObjectID          string          `json:"oid,omitempty"`
	Claims            json.RawMessage `json:"-"`
}

func (IDTokenClaims) String() string     { return "Microsoft OAuth identity claims" }
func (c IDTokenClaims) GoString() string { return c.String() }

func multiTenant(authority string) bool {
	return strings.EqualFold(authority, "common") || strings.EqualFold(authority, "organizations") || strings.EqualFold(authority, "consumers")
}

func AllowedIssuers(authority, signingTenant string) []string {
	if multiTenant(authority) {
		if !tenantGUID.MatchString(signingTenant) {
			return nil
		}
		personal := strings.EqualFold(signingTenant, personalTenant)
		if strings.EqualFold(authority, "organizations") && personal || strings.EqualFold(authority, "consumers") && !personal {
			return nil
		}
		authority = signingTenant
	}
	if !tenant.MatchString(authority) || authority == "." || authority == ".." {
		return nil
	}
	return []string{"https://login.microsoftonline.com/" + authority + "/v2.0", "https://sts.windows.net/" + authority + "/"}
}

func (p *Provider) VerifyIDToken(ctx context.Context, raw string) (IDTokenClaims, error) {
	result, err := p.verifyIdentity(ctx, raw)
	if err != nil && ctx.Err() == nil {
		operation := "verifyIdToken"
		if errors.Is(err, errSigningKeyRequest) {
			operation = "getJwks"
		}
		analytics.TrackBondFailure(ctx, p.registry, analytics.BondFailure{Bond: "oauth-microsoft", Operation: operation, ErrorName: "Error"})
	}
	return result, err
}

func (p *Provider) verifyIdentity(ctx context.Context, raw string) (IDTokenClaims, error) {
	if raw == "" || len(raw) > 32<<10 || p.audience == "" {
		return IDTokenClaims{}, ErrIdentity
	}
	claims := jwt.MapClaims{}
	var selected signingKey
	parsed, err := jwt.ParseWithClaims(raw, claims, func(token *jwt.Token) (any, error) {
		id, _ := token.Header["kid"].(string)
		key, err := p.keys.get(ctx, id)
		selected = key
		return key.public, err
	}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithStrictDecoding(), jwt.WithJSONNumber(),
		jwt.WithExpirationRequired(), jwt.WithTimeFunc(p.clock))
	if ctx.Err() != nil {
		return IDTokenClaims{}, ctx.Err()
	}
	if errors.Is(err, errSigningKeyRequest) {
		return IDTokenClaims{}, errSigningKeyRequest
	}
	if err != nil || !parsed.Valid {
		return IDTokenClaims{}, ErrIdentity
	}
	subject, _ := claims["sub"].(string)
	issuer, _ := claims["iss"].(string)
	audience, _ := claims["aud"].(string)
	signingTenant, _ := claims["tid"].(string)
	issuedAt, issuedError := claims.GetIssuedAt()
	expiresAt, expiryError := claims.GetExpirationTime()
	multi := multiTenant(p.tenant)
	if strings.TrimSpace(subject) == "" || audience != p.audience || issuedError != nil || issuedAt == nil || expiryError != nil || expiresAt == nil ||
		!slices.Contains(AllowedIssuers(p.tenant, signingTenant), issuer) || !multi && signingTenant != p.tenant {
		return IDTokenClaims{}, ErrIdentity
	}
	if (multi || selected.jwk.Issuer != "") && (signingTenant == "" || strings.ReplaceAll(selected.jwk.Issuer, "{tenantid}", signingTenant) != issuer) {
		return IDTokenClaims{}, ErrIdentity
	}
	encoded, err := json.Marshal(claims)
	if err != nil {
		return IDTokenClaims{}, ErrIdentity
	}
	result := IDTokenClaims{Subject: subject, Issuer: issuer, Audience: audience, ExpiresAt: expiresAt.Unix(), IssuedAt: issuedAt.Unix(), TenantID: signingTenant, Claims: encoded}
	result.Email, _ = claims["email"].(string)
	result.PreferredUsername, _ = claims["preferred_username"].(string)
	result.Name, _ = claims["name"].(string)
	result.ObjectID, _ = claims["oid"].(string)
	return result, nil
}
