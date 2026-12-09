package walletpass

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
	"github.com/smallstep/pkcs7"
	"github.com/youmark/pkcs8"
)

func TestWalletPassRoutesDecodeTheIdentityOnce(t *testing.T) {
	var called string
	apple, err := NewAppleHandler(AppleHandlerOptions{Resolve: func(_ *http.Request, id string) (*AppleOptions, error) {
		called = id
		return nil, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	standard := http.NewServeMux()
	standard.HandleFunc("GET /wallet/apple/{passId}", apple)
	chiRouter := chi.NewRouter()
	chiRouter.Get("/wallet/apple/{passId}", apple)
	for _, router := range []struct {
		name string
		mux  http.Handler
	}{{"net-http", standard}, {"chi", chiRouter}} {
		t.Run(router.name, func(t *testing.T) {
			for _, test := range []struct{ segment, expected string }{
				{"go%2Fa", "go/a"}, {"go%252Fa", "go%2Fa"}, {"g%6f%252Fa", "go%2Fa"},
			} {
				called = ""
				request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wallet/apple/"+test.segment, nil)
				response := httptest.NewRecorder()
				router.mux.ServeHTTP(response, request)
				if response.Code != http.StatusNotFound || called != test.expected {
					t.Errorf("segment %q resolved to %q with HTTP %d", test.segment, called, response.Code)
				}
			}
			called = ""
			request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wallet/apple/go%00invalid", nil)
			response := httptest.NewRecorder()
			router.mux.ServeHTTP(response, request)
			if response.Code != http.StatusBadRequest || called != "" {
				t.Fatal("control bytes reached the pass resolver")
			}
		})
	}
}

func TestWalletSigningConfigDoesNotSerializeSecrets(t *testing.T) {
	const synthetic = "go-fixture-private-signing-data"
	for _, config := range []any{
		AppleCertificates{SignerKeyPEM: synthetic, Password: synthetic},
		GoogleServiceAccount{PrivateKey: synthetic},
	} {
		data, err := json.Marshal(config)
		if err != nil || string(data) != "{}" || strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), synthetic) {
			t.Fatal("signing material appeared in diagnostic serialization")
		}
	}
	pass := ApplePass{AuthenticationToken: synthetic}
	data, err := json.Marshal(pass)
	if err != nil || !strings.Contains(string(data), synthetic) || strings.Contains(fmt.Sprintf("%v %+v %#v", pass, pass, pass), synthetic) {
		t.Fatal("the Apple's signed pass token was lost from the payload or exposed in diagnostics")
	}
}

func certificates(t *testing.T) AppleCertificates {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	issuerKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	generatedAt := time.Now().UTC()
	issuer := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Go Test WWDR"},
		NotBefore: generatedAt.Add(-time.Hour), NotAfter: generatedAt.Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	issuerDER, err := x509.CreateCertificate(rand.Reader, issuer, issuer, &issuerKey.PublicKey, issuerKey)
	if err != nil {
		t.Fatal(err)
	}
	publisher := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "Go Test Wallet Pass"},
		NotBefore: generatedAt.Add(-time.Hour), NotAfter: generatedAt.Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
	}
	signingDER, err := x509.CreateCertificate(rand.Reader, publisher, issuer, &key.PublicKey, issuerKey)
	if err != nil {
		t.Fatal(err)
	}
	return AppleCertificates{
		SignerCertPEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: signingDER})),
		WWDRCertPEM:   string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: issuerDER})),
		SignerKeyPEM:  string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
	}
}

func appleFixture() ApplePass {
	return ApplePass{
		PassTypeIdentifier: "pass.test.example.go", TeamIdentifier: "GOTESTTEAM", SerialNumber: "go-ticket",
		OrganizationName: "Go Test Wallet", Description: "Test admission pass", EventTicket: &AppleStyle{
			Primary: []AppleField{{Key: "go-event", Label: "Event", Value: "Go Meetup"}},
		}, Additional: map[string]any{"expirationDate": "2027-01-01T00:00:00Z"},
	}
}

func unzip(t *testing.T, raw []byte) map[string][]byte {
	t.Helper()
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatal(err)
	}
	files := make(map[string][]byte, len(z.File))
	for _, entry := range z.File {
		f, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(f)
		_ = f.Close()
		if err != nil {
			t.Fatal(err)
		}
		files[entry.Name] = b
	}
	return files
}

func TestApplePassDetachedCMSAndManifest(t *testing.T) {
	if CRC32([]byte("123456789")) != 0xcbf43926 || SHA1Hex([]byte("abc")) != "a9993e364706816aba3e25717850c26c9cd0d89d" {
		t.Fatal("pass digest functions did not match their wire formats")
	}
	certs := certificates(t)
	key, err := parseRSA(certs.SignerKeyPEM, "")
	if err != nil {
		t.Fatal(err)
	}
	coded, err := pkcs8.MarshalPrivateKey(key, []byte("go-fixture-passphrase"), nil)
	if err != nil {
		t.Fatal(err)
	}
	certs.SignerKeyPEM = string(pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: coded}))
	certs.Password = "go-fixture-passphrase"
	assets := map[string][]byte{"icon.png": []byte("go-icon"), "en.lproj/pass.strings": []byte("go-localized")}
	pass := appleFixture()
	raw, err := CreateApplePass(pass, certs, assets)
	if err != nil {
		t.Fatalf("sign Apple pass with matching encrypted key and issuer: %v", err)
	}
	files := unzip(t, raw)
	var full map[string]any
	if err := json.Unmarshal(files["pass.json"], &full); err != nil || full["formatVersion"] != float64(1) ||
		full["serialNumber"] != "go-ticket" || full["expirationDate"] == nil || len(files) != 5 {
		t.Fatalf("Apple pass metadata or asset layout changed: %v", err)
	}
	var manifest map[string]string
	if err := json.Unmarshal(files["manifest.json"], &manifest); err != nil || len(manifest) != 3 ||
		manifest["icon.png"] != SHA1Hex(files["icon.png"]) || manifest["en.lproj/pass.strings"] != SHA1Hex(files["en.lproj/pass.strings"]) ||
		manifest["pass.json"] != SHA1Hex(files["pass.json"]) {
		t.Fatalf("Apple pass manifest does not cover the archived bytes: %v", err)
	}
	signature, err := pkcs7.Parse(files["signature"])
	if err != nil || len(signature.Content) != 0 || len(signature.Certificates) != 2 {
		t.Fatalf("Apple pass signature was not detached or did not include the signer and issuer: %v", err)
	}
	signature.Content = files["manifest.json"]
	if err := signature.Verify(); err != nil {
		t.Fatalf("independent certificate signature validation failed: %v", err)
	}
	if binary, err := exec.LookPath("openssl"); err == nil {
		workspace := t.TempDir()
		sig := filepath.Join(workspace, "go-signature")
		manifest := filepath.Join(workspace, "go-manifest.json")
		if err := os.WriteFile(sig, files["signature"], 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(manifest, files["manifest.json"], 0600); err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), binary, "cms", "-verify", "-inform", "DER", "-in", sig, "-content", manifest, "-binary", "-noverify")
		if err := command.Run(); err != nil {
			t.Fatalf("OpenSSL could not verify the detached Apple signature: %v", err)
		}
	}
	signature.Content = []byte("go-edited")
	if signature.Verify() == nil {
		t.Fatal("a changed Apple manifest passed validation")
	}
	if _, err := CreateApplePass(pass, certs, map[string][]byte{"../outside.png": nil}); !errors.Is(err, ErrInput) {
		t.Fatalf("invalid archive member accepted: %v", err)
	}
	if _, err := CreateApplePass(pass, certs, map[string][]byte{"PASS.JSON": nil}); !errors.Is(err, ErrInput) {
		t.Fatalf("asset could replace required Apple metadata: %v", err)
	}
	certs.Password = "go-incorrect"
	if _, err := CreateApplePass(pass, certs, nil); !errors.Is(err, ErrSigningKey) || strings.Contains(err.Error(), certs.Password) ||
		strings.Contains(fmt.Sprintf("%#v", certs), certs.Password) {
		t.Fatalf("wrong passphrase was accepted or exposed: %v", err)
	}
}

func googleFixture(t *testing.T) (GoogleOptions, *rsa.PublicKey) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return GoogleOptions{
		Class:  GoogleClass{"id": "123.go-class", "eventName": "Go Fixture"},
		Object: GoogleObject{"id": "123.go-ticket", "classId": "123.go-class", "state": "ACTIVE"},
		ServiceAccount: GoogleServiceAccount{
			ClientEmail: "go-wallet@example.test",
			PrivateKey:  string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
		},
		Now: func() time.Time { return time.Unix(1750012345, 0).UTC() },
	}, &key.PublicKey
}

func verifyGoogleJWT(t *testing.T, raw string, key *rsa.PublicKey, kind PassType) {
	t.Helper()
	token, err := jwt.Parse(raw, func(_ *jwt.Token) (any, error) { return key, nil }, jwt.WithValidMethods([]string{"RS256"}), jwt.WithAudience("google"))
	if err != nil || !token.Valid || token.Header["typ"] != "JWT" {
		t.Fatalf("the Google Wallet JWT signature or JOSE header did not validate: %v", err)
	}
	claims := token.Claims.(jwt.MapClaims)
	payload, _ := claims["payload"].(map[string]any)
	if claims["iss"] != "go-wallet@example.test" || claims["typ"] != "savetowallet" || claims["iat"] != float64(1750012345) ||
		payload[string(kind)+"Classes"] == nil || payload[string(kind)+"Objects"] == nil || len(payload) != 2 {
		t.Fatal("Google Wallet claims do not match the specified pass type")
	}
}

func TestGoogleWalletRS256TypesAndHandlers(t *testing.T) {
	input, key := googleFixture(t)
	for _, kind := range []PassType{EventTicket, Offer, Coupon, Loyalty, GiftCard, Flight, Transit, Generic, ""} {
		input.PassType = kind
		token, err := CreateGoogleWalletJWT(input)
		if err != nil {
			t.Fatal(err)
		}
		expected := kind
		if kind == Coupon {
			expected = Offer
		} else if kind == "" {
			expected = EventTicket
		}
		verifyGoogleJWT(t, token, key, expected)
	}
	input.PassType = Coupon
	google, err := NewGoogleHandler(GoogleHandlerOptions{Resolve: func(r *http.Request, id string) (*GoogleOptions, error) {
		if id == "go/a" && r.Header.Get("X-Fixture") == "go-user" {
			return &input, nil
		}
		return nil, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/wallet/google/go%2Fa", nil)
	request.Header.Set("X-Fixture", "go-user")
	request.SetPathValue("passId", "go%2Fa")
	response := httptest.NewRecorder()
	google(response, request)
	location, matches := strings.CutPrefix(response.Header().Get("Location"), DefaultGoogleSaveURL)
	if response.Code != 302 || !matches || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Google Wallet redirect failed: HTTP %d", response.Code)
	}
	verifyGoogleJWT(t, location, key, Offer)
	request.Header.Del("X-Fixture")
	response = httptest.NewRecorder()
	google(response, request)
	if response.Code != 404 || response.Header().Get("Location") != "" {
		t.Fatal("declined Google Wallet request was issued a pass")
	}
	certs := certificates(t)
	apple, err := NewAppleHandler(AppleHandlerOptions{Resolve: func(_ *http.Request, id string) (*AppleOptions, error) {
		if id != "go-ticket" {
			return nil, nil
		}
		return &AppleOptions{Pass: appleFixture(), Certificates: certs}, nil
	}, FileName: func(_ string) string { return "go-event.pkpass" }})
	if err != nil {
		t.Fatal(err)
	}
	request = httptest.NewRequest(http.MethodGet, "/wallet/apple/go-ticket", nil)
	request.SetPathValue("passId", "go-ticket")
	response = httptest.NewRecorder()
	apple(response, request)
	disposition, info, err := mime.ParseMediaType(response.Header().Get("Content-Disposition"))
	if err != nil || response.Code != 200 || response.Header().Get("Content-Type") != AppleContentType ||
		disposition != "attachment" || info["filename"] != "go-event.pkpass" || len(unzip(t, response.Body.Bytes())) != 3 {
		t.Fatalf("Apple Wallet download was malformed: HTTP %d %v", response.Code, err)
	}
	request.SetPathValue("passId", "")
	response = httptest.NewRecorder()
	apple(response, request)
	if response.Code != 400 {
		t.Fatalf("Apple Wallet request without a pass id returned HTTP %d", response.Code)
	}
	input.Object["classId"] = "123.go-different"
	if _, err := CreateGoogleWalletJWT(input); !errors.Is(err, ErrInput) {
		t.Fatalf("unrelated Google Wallet class and object could be signed: %v", err)
	}
}
