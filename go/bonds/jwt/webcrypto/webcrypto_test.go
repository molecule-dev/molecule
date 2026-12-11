package webcrypto_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"
	"github.com/molecule-dev/molecule/go/bonds/jwt/webcrypto"
)

func TestWebCryptoJWTContract(t *testing.T) {
	secret := strings.Repeat("go-synthetic-", 3)
	now := time.Unix(1796760000, 0)
	config := webcrypto.Config{Secret: secret, Clock: func() time.Time { return now }}
	provider, err := webcrypto.New(config)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), secret) ||
		fmt.Sprintf("%#v %+v", config, config) != "Web Crypto JWT configuration Web Crypto JWT configuration" ||
		fmt.Sprintf("%#v %+v", provider, provider) != "Web Crypto JWT provider Web Crypto JWT provider" {
		t.Fatal("formatted Web Crypto bindings disclosed signing material")
	}
	payload := map[string]any{"sub": "go-subject", "iat": 7, "exp": 8, "values": []string{"one", "two"}}
	signed, err := provider.Sign(payload)
	if err != nil || payload["iat"] != 7 || payload["exp"] != 8 {
		t.Fatalf("signing altered caller claims: %v", err)
	}
	parsed, err := provider.Verify(signed)
	if err != nil || parsed["sub"] != "go-subject" || parsed["iat"] != json.Number("1796760000") || parsed["exp"] != json.Number("1797364800") {
		t.Fatalf("invalid JWT claims = %#v, %v", parsed, err)
	}
	unsigned := signed[:strings.LastIndex(signed, ".")+1]
	if provider.Decode("invalid") != nil || provider.Decode(unsigned)["sub"] != "go-subject" || webcrypto.Decode(unsigned)["sub"] != "go-subject" {
		t.Fatal("unsigned inspection did not preserve the payload shape")
	}
	for name, claims := range map[string]jwt.MapClaims{
		"expired":          {"iat": now.Unix() - 100, "exp": now.Unix() - 1},
		"no-iat":           {"exp": now.Unix() + 100},
		"no-exp":           {"iat": now.Unix()},
		"no-type":          {"iat": now.Unix(), "exp": now.Unix() + 100},
		"unknown-critical": {"iat": now.Unix(), "exp": now.Unix() + 100},
		"unencoded":        {"iat": now.Unix(), "exp": now.Unix() + 100},
	} {
		t.Run(name, func(t *testing.T) {
			token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
			switch name {
			case "no-type":
				delete(token.Header, "typ")
			case "unknown-critical":
				token.Header["crit"] = []string{"go-unknown"}
				token.Header["go-unknown"] = "go-fixture"
			case "unencoded":
				token.Header["b64"] = false
			}
			encoded, err := token.SignedString([]byte(secret))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := provider.Verify(encoded); !errors.Is(err, webcrypto.ErrToken) {
				t.Fatalf("invalid signed token was accepted: %v", err)
			}
		})
	}
	other, _ := webcrypto.New(webcrypto.Config{Secret: strings.Repeat("x", 32), Clock: config.Clock})
	if _, err := other.Verify(signed); !errors.Is(err, webcrypto.ErrToken) {
		t.Fatalf("JWT verified with a different key: %v", err)
	}
}

func TestWebCryptoJWTNodeInterop(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("MOLECULE_TEST_NODE_CRYPTO") != "" {
			t.Fatal("Node.js is required for Web Crypto interoperability")
		}
		t.Skip("Node.js is unavailable")
	}
	secret := strings.Repeat("go-synthetic-", 3)
	now := time.Unix(1796760000, 0)
	provider, err := webcrypto.New(webcrypto.Config{Secret: secret, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	native, err := provider.Sign(map[string]any{"userId": "go-user", "deviceId": "go-device"})
	if err != nil {
		t.Fatal(err)
	}
	input, _ := json.Marshal([]any{secret, now.Unix(), native})
	command := exec.CommandContext(t.Context(), node, "--input-type=module", "-e", `
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [secret, now, token] = JSON.parse(readFileSync(0, 'utf8'));
const subtle = webcrypto.subtle;
const key = await subtle.importKey('raw', Buffer.from(secret), {name:'HMAC', hash:'SHA-256'}, false, ['verify', 'sign']);
const [header, body, signature] = token.split('.');
const h = JSON.parse(Buffer.from(header, 'base64url'));
if (h.alg !== 'HS256' || h.typ !== 'JWT' || !await subtle.verify('HMAC', key, Buffer.from(signature, 'base64url'), Buffer.from(header + '.' + body))) process.exit(2);
const go = JSON.parse(Buffer.from(body, 'base64url'));
if (go.userId !== 'go-user' || go.deviceId !== 'go-device' || go.iat !== now || go.exp !== now + 604800) process.exit(3);
const payload = {sub:'node-go-subject', aud:['go-web'], iat:now, exp:now + 60};
const data = header + '.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
const signed = Buffer.from(await subtle.sign('HMAC', key, Buffer.from(data)));
process.stdout.write(data + '.' + signed.toString('base64url'));
`)
	command.Stdin = strings.NewReader(string(input))
	output, err := command.Output()
	if err != nil {
		t.Fatalf("Node HS256 interoperability check failed: %v", err)
	}
	claims, err := provider.Verify(string(output))
	if err != nil || claims["sub"] != "node-go-subject" || claims["exp"] != json.Number("1796760060") {
		t.Fatalf("native provider could not verify Node HS256 claims: %v", err)
	}
}
