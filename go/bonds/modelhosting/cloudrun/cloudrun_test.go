package cloudrun

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

func TestCloudRunAdminAndOAuthProtocol(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	credentials, err := json.Marshal(accountKey{Email: "go-test@example.invalid", KeyID: "go-fixture", PEM: string(keyPEM)})
	if err != nil {
		t.Fatal(err)
	}
	const (
		parent  = "projects/go-hosting-fixture/locations/us-central1"
		id      = parent + "/services/go-test-model"
		foreign = parent + "/services/go-foreign-model"
		uri     = "https://go-test-model.example.run.app"
	)
	var lock sync.Mutex
	var host string
	var current *service
	var authRequests, idRequests, writes, lists int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		w.Header().Set("Content-Type", "application/json")
		reply := func(body any) { _ = json.NewEncoder(w).Encode(body) }
		if r.URL.Path == "/token" {
			if r.Method != http.MethodPost || r.ParseForm() != nil || r.PostForm.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
				t.Error("invalid token exchange request")
				http.Error(w, "invalid grant", http.StatusBadRequest)
				return
			}
			claims, err := checkAssertion(r.PostForm.Get("assertion"), &key.PublicKey)
			if err != nil || claims["iss"] != "go-test@example.invalid" || claims["aud"] != host+"/token" {
				t.Error("incorrect service-account assertion")
				http.Error(w, "invalid assertion", http.StatusBadRequest)
				return
			}
			if claims["target_audience"] == uri {
				idRequests++
				reply(map[string]any{"id_token": "go-fixture-id", "expires_in": 3600})
				return
			}
			if claims["scope"] != cloudPlatformScope {
				t.Error("incorrect Cloud Platform scope")
			}
			authRequests++
			reply(map[string]any{"access_token": "go-fixture-oauth", "expires_in": 3600})
			return
		}
		if r.Header.Get("Authorization") != "Bearer go-fixture-oauth" {
			t.Error("Cloud Run Admin request omitted OAuth authority")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v2/" + id:
			if current == nil {
				http.NotFound(w, r)
				return
			}
			reply(current)
		case "GET /v2/" + foreign:
			reply(service{Name: foreign, URI: uri})
		case "GET /v2/" + parent + "/services":
			lists++
			if r.URL.Query().Get("pageToken") == "" {
				reply(map[string]any{"services": []service{{Name: foreign}}, "nextPageToken": "go-page/next+2"})
				return
			}
			if r.URL.Query().Get("pageToken") != "go-page/next+2" {
				t.Error("pagination token changed")
			}
			reply(map[string]any{"services": []*service{current}})
		case "POST /v2/" + parent + "/services":
			writes++
			var input service
			if json.NewDecoder(r.Body).Decode(&input) != nil || r.URL.Query().Get("serviceId") != "go-test-model" || input.InvokerIAMDisabled || input.Template.ServiceAccount != "go-fixture@example.invalid" ||
				input.Template.NodeSelector["accelerator"] != "nvidia-l4" || len(input.Template.Containers) != 1 {
				t.Error("incorrect create-service request")
				http.Error(w, "invalid create", http.StatusBadRequest)
				return
			}
			image := input.Template.Containers[0]
			if len(image.Env) != 2 || image.Env[1].Value != "" || image.Env[1].ValueSource == nil || image.Env[1].ValueSource.Secret.Name != "go-fixture" || image.Env[1].ValueSource.Secret.Version != "latest" || image.Resources.CPUIdle || image.Resources.Limits["memory"] != "16384Mi" {
				t.Error("incorrect resource defaults or secret binding")
			}
			input.Name, input.URI, input.TerminalCondition.State = id, uri, "CONDITION_SUCCEEDED"
			current = &input
			reply(map[string]string{"name": "operations/go-created"})
		case "PATCH /v2/" + id:
			writes++
			var change service
			if json.NewDecoder(r.Body).Decode(&change) != nil || change.Name != id {
				t.Error("incorrect update-service request")
			}
			if r.URL.Query().Get("updateMask") == "template.scaling,template.maxInstanceRequestConcurrency" {
				current.Template.Scaling = change.Template.Scaling
				current.Template.Concurrency = change.Template.Concurrency
			} else {
				current.InvokerIAMDisabled = change.InvokerIAMDisabled
			}
			reply(map[string]string{"name": "operations/go-updated"})
		case "DELETE /v2/" + id:
			writes++
			current = nil
			reply(map[string]string{"name": "operations/go-deleted"})
		default:
			t.Errorf("unexpected fixture request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	lock.Lock()
	host = server.URL
	lock.Unlock()
	provider, err := New(Config{Project: "go-hosting-fixture", APIBaseURL: server.URL, TokenURL: server.URL + "/token",
		ServiceAccountJSON: string(credentials), RuntimeServiceAccount: "go-fixture@example.invalid", EURegion: "us-central1", PollInterval: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	spec := modelhosting.Spec{Name: "go-test-model", Image: "registry.invalid/go-model:fixture", Port: 8080, HealthPath: "/healthz",
		Scaling: modelhosting.Scaling{MaxInstances: 2}, Accelerator: modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 24},
		Region: "us", Access: modelhosting.Private, Env: map[string]string{"APP_ENV": "test"}, SecretEnv: map[string]string{"MODEL_KEY": "go-fixture:latest"}}
	endpoint, err := provider.Deploy(ctx, spec, modelhosting.DeployOptions{Timeout: time.Second})
	if err != nil || endpoint.ID != id || endpoint.Status != modelhosting.Ready || endpoint.Region != "us-central1" || endpoint.URL != uri {
		t.Fatalf("deploy failed with status %q: %v", endpoint.Status, err)
	}
	for range 2 {
		headers, err := provider.AuthHeaders(ctx, id)
		if err != nil || headers.Get("Authorization") != "Bearer go-fixture-id" {
			t.Fatalf("private endpoint authentication failed: %v", err)
		}
	}
	known, err := provider.List(ctx)
	if err != nil || len(known) != 1 || known[0].ID != id || known[0].Accelerator.Model != "nvidia-l4" {
		t.Fatalf("managed endpoint listing failed: %v", err)
	}
	resized, err := provider.Scale(ctx, id, modelhosting.Scaling{MinInstances: 1, MaxInstances: 3, Concurrency: 2})
	if err != nil || resized.Scaling.MaxInstances != 3 || resized.Scaling.Concurrency != 2 {
		t.Fatalf("scaling failed: %v", err)
	}
	if err := provider.Remove(ctx, foreign); !errors.Is(err, modelhosting.ErrUnsupported) {
		t.Fatalf("unmanaged endpoint removal: %v", err)
	}
	if _, err := provider.Get(ctx, "projects/go-other/locations/us-central1/services/go-test-model"); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("cross-project access: %v", err)
	}
	spec.Access = modelhosting.Public
	if _, err := provider.Deploy(ctx, spec, modelhosting.DeployOptions{Timeout: time.Second}); err != nil {
		t.Fatal(err)
	}
	if headers, err := provider.AuthHeaders(ctx, id); err != nil || len(headers) != 0 {
		t.Fatalf("public endpoint authentication: %v", err)
	}
	for range 2 {
		if err := provider.Remove(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	if endpoint, err := provider.Get(ctx, id); endpoint != nil || err != nil {
		t.Fatalf("deleted endpoint: %v", err)
	}
	lock.Lock()
	defer lock.Unlock()
	if writes != 4 || authRequests != 1 || idRequests != 1 || lists != 2 {
		t.Fatalf("requests create/update/delete=%d oauth=%d id=%d list=%d", writes, authRequests, idRequests, lists)
	}
}

func checkAssertion(value string, key *rsa.PublicKey) (map[string]any, error) {
	parts := strings.Split(value, ".")
	if len(parts) != 3 {
		return nil, errors.New("invalid fixture assertion structure")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature); err != nil {
		return nil, err
	}
	claims, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var result map[string]any
	err = json.Unmarshal(claims, &result)
	return result, err
}

func TestCloudRunRejectsInlineSecretsAndUnavailableGPUs(t *testing.T) {
	spec := modelhosting.Spec{SecretEnv: map[string]string{"GO_TOKEN": "go-inline-fixture"}}
	if _, err := buildService(spec, "us-central1", ""); !errors.Is(err, modelhosting.ErrSpec) {
		t.Fatalf("inline secret was accepted: %v", err)
	}
	spec.Accelerator = modelhosting.Accelerator{Kind: modelhosting.GPU, MinVRAMGB: 80}
	if _, err := buildService(spec, "us-central1", ""); !errors.Is(err, modelhosting.ErrUnsupported) {
		t.Fatalf("unavailable GPU was accepted: %v", err)
	}
}
