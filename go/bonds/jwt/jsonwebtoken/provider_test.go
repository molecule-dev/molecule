package jsonwebtoken_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/jwt/jsonwebtoken"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestJSONWebTokenAlgorithmsAndClaims(t *testing.T) {
	rsaKeys, err := jwt.GenerateRSAKeyPair()
	if err != nil {
		t.Fatal("could not prepare the ephemeral RSA fixture")
	}
	ec256 := ecFixture(t, elliptic.P256())
	ec384 := ecFixture(t, elliptic.P384())
	ec512 := ecFixture(t, elliptic.P521())
	shared := jwt.KeyPair{PrivateKey: []byte(strings.Repeat("z", 64))}
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	for _, fixture := range []struct {
		algorithm jwt.Algorithm
		key       jwt.KeyPair
	}{
		{jwt.HS256, shared}, {jwt.HS384, shared}, {jwt.HS512, shared},
		{jwt.RS256, rsaKeys}, {jwt.RS384, rsaKeys}, {jwt.RS512, rsaKeys},
		{jwt.PS256, rsaKeys}, {jwt.PS384, rsaKeys}, {jwt.PS512, rsaKeys},
		{jwt.ES256, ec256}, {jwt.ES384, ec384}, {jwt.ES512, ec512},
	} {
		t.Run(string(fixture.algorithm), func(t *testing.T) {
			config := jsonwebtoken.Config{Algorithm: fixture.algorithm, SigningKey: fixture.key.PrivateKey, VerificationKey: fixture.key.PublicKey,
				Clock: func() time.Time { return now }}
			provider, err := jsonwebtoken.New(config)
			if err != nil {
				t.Fatal("configured algorithm could not read its ephemeral key fixture")
			}
			registry := new(bond.Registry)
			if err := jwt.SetClaimsProvider(registry, provider); err != nil {
				t.Fatal(err)
			}
			payload := jwt.Payload{"activity": "go-structured-claim", "iat": now.Unix()}
			options := jwt.SignOptions{Algorithm: fixture.algorithm, ExpiresIn: time.Minute,
				Audience: []string{"go-audience-first", "go-audience-second"}, Issuer: "go-issuer", Subject: "go-subject", ID: "go-id", KeyID: "go-key-id"}
			token, err := jwt.Sign(t.Context(), registry, payload, options)
			if err != nil || token == "" || len(payload) != 2 {
				t.Fatal("signing failed or mutated the caller's payload")
			}
			verification := jwt.VerifyOptions{Algorithms: []jwt.Algorithm{fixture.algorithm}, Audience: []string{"go-audience-second"},
				Issuer: []string{"go-backup-issuer", "go-issuer"}, Subject: "go-subject", MaxAge: 30 * time.Second}
			verified, err := jwt.Verify(t.Context(), registry, token, verification)
			if err != nil || verified.Payload["activity"] != "go-structured-claim" || verified.Header["alg"] != string(fixture.algorithm) ||
				verified.Header["kid"] != "go-key-id" || verified.Signature == "" || verified.Payload["jti"] != "go-id" {
				t.Fatal("verified token lost claims, header or signature")
			}
			inspected, err := jwt.DecodeUnverified(registry, token)
			if err != nil || inspected.Signature != verified.Signature || inspected.Payload["sub"] != "go-subject" {
				t.Fatal("unverified inspection was inconsistent with the decoded token")
			}
			verification.Audience = []string{"go-other-audience"}
			if _, err := jwt.Verify(t.Context(), registry, token, verification); !errors.Is(err, jsonwebtoken.ErrToken) {
				t.Fatal("verification accepted a different audience")
			}
		})
	}
}

func TestJSONWebTokenLifetimeAndDeviceSession(t *testing.T) {
	keys, err := jwt.GenerateRSAKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	provider, err := jsonwebtoken.New(jsonwebtoken.Config{SigningKey: keys.PrivateKey, VerificationKey: keys.PublicKey, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	nbf := 10 * time.Second
	raw, err := provider.SignToken(t.Context(), jwt.Payload{"scope": "go-scope"}, jwt.SignOptions{ExpiresIn: time.Minute, NotBefore: &nbf})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.VerifyToken(t.Context(), raw, jwt.VerifyOptions{}); !errors.Is(err, jsonwebtoken.ErrToken) {
		t.Fatal("token was accepted before its authenticated not-before time")
	}
	if _, err := provider.VerifyToken(t.Context(), raw, jwt.VerifyOptions{ClockTolerance: 10 * time.Second}); err != nil {
		t.Fatal("explicit clock tolerance did not apply to the not-before claim")
	}
	if _, err := provider.VerifyToken(t.Context(), raw, jwt.VerifyOptions{Algorithms: []jwt.Algorithm{jwt.HS256}}); !errors.Is(err, jsonwebtoken.ErrAlgorithm) {
		t.Fatal("an incompatible algorithm configuration was accepted")
	}
	if _, err := provider.SignToken(t.Context(), jwt.Payload{}, jwt.SignOptions{Header: map[string]any{"alg": "RS384"}}); !errors.Is(err, jsonwebtoken.ErrOptions) {
		t.Fatal("custom claims could replace the provider's configured algorithm")
	}
	verifier, err := jsonwebtoken.New(jsonwebtoken.Config{VerificationKey: keys.PublicKey, Clock: func() time.Time { return now.Add(time.Minute) }})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifier.Sign(jwt.Payload{}); !errors.Is(err, jsonwebtoken.ErrKey) {
		t.Fatal("verification-only key was accepted as a signing credential")
	}
	if _, err := verifier.Verify(raw); !errors.Is(err, jsonwebtoken.ErrToken) {
		t.Fatal("expired token was accepted by the verification-only provider")
	}
	sessions := provider.Sessions()
	claims := jwt.Claims{UserID: "go-identity", DeviceID: "go-device", IssuedAt: now, ExpiresAt: now.Add(time.Minute),
		Authorization: &jwt.AuthorizationClaims{Permissions: []string{"roomType:manage"}}}
	credential, err := sessions.Sign(claims)
	if err != nil {
		t.Fatal("device-bound session signer rejected valid claims")
	}
	if got, err := sessions.Verify(credential, now); err != nil || got.UserID != claims.UserID || got.DeviceID != claims.DeviceID || !got.ExpiresAt.Equal(claims.ExpiresAt) ||
		!got.Authorization.AllowsAdministration("roomType:manage") || got.Authorization.AllowsAdministration("go-other:manage") {
		t.Fatal("session verifier lost the device-bound identity or lifespan")
	}
	if _, err := sessions.Verify(raw, now.Add(20*time.Second)); !errors.Is(err, jsonwebtoken.ErrClaims) {
		t.Fatal("generic token was accepted as a device session")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := provider.VerifyToken(canceled, raw, jwt.VerifyOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatal("token verification did not honor cancellation")
	}
}

func TestJSONWebTokenNodeInteroperability(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_NODE_CRYPTO") != "1" {
		t.Skip("enable live Node crypto interoperability")
	}
	keys, err := jwt.GenerateRSAKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	provider, err := jsonwebtoken.New(jsonwebtoken.Config{SigningKey: keys.PrivateKey, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	token, err := provider.Sign(jwt.Payload{"source": "go-runtime"})
	if err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(map[string]any{"public": string(keys.PublicKey), "token": token, "now": now.Unix()})
	if err != nil {
		t.Fatal("could not assemble the public interoperability fixture")
	}
	const script = `
import {generateKeyPairSync, sign, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';
const fixture = JSON.parse(readFileSync(0));
const [header, claims, signature] = fixture.token.split('.');
if (JSON.parse(Buffer.from(header, 'base64url')).alg !== 'RS256' || JSON.parse(Buffer.from(claims, 'base64url')).source !== 'go-runtime') process.exit(1);
if (!verify('RSA-SHA256', Buffer.from(header + '.' + claims), fixture.public, Buffer.from(signature, 'base64url'))) process.exit(2);
const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048, publicKeyEncoding: {type: 'spki', format: 'pem'}});
const prefix = Buffer.from(JSON.stringify({alg: 'RS256', typ: 'JWT'})).toString('base64url') + '.' +
  Buffer.from(JSON.stringify({source: 'go-node-interop', iat: fixture.now, exp: fixture.now + 60})).toString('base64url');
const nodeToken = prefix + '.' + sign('RSA-SHA256', Buffer.from(prefix), privateKey).toString('base64url');
process.stdout.write(JSON.stringify({publicKey, nodeToken}));`
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script)
	command.Stdin = bytes.NewReader(input)
	result, err := command.Output()
	if err != nil {
		t.Fatal("Node could not validate the Go-issued token")
	}
	var fromNode struct{ PublicKey, NodeToken string }
	if err := json.Unmarshal(result, &fromNode); err != nil {
		t.Fatal("could not decode Node's public interoperability data")
	}
	nodeVerifier, err := jsonwebtoken.New(jsonwebtoken.Config{VerificationKey: []byte(fromNode.PublicKey), Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal("Go could not load the Node-generated public key")
	}
	if claims, err := nodeVerifier.Verify(fromNode.NodeToken); err != nil || claims["source"] != "go-node-interop" {
		t.Fatal("Go could not verify Node's independently signed token")
	}
}

func ecFixture(t *testing.T, curve elliptic.Curve) jwt.KeyPair {
	t.Helper()
	key, err := ecdsa.GenerateKey(curve, rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return jwt.KeyPair{PrivateKey: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private}),
		PublicKey: pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: public})}
}
