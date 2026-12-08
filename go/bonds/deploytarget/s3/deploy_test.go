package s3

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	native "github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"

	uploads "github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/core/deploytarget"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const testPrefix = "go-deploy/"

func sample(release string) deploytarget.Request {
	base := " /go-site/ "
	return deploytarget.Request{SiteID: "go-site", ReleaseID: release,
		Routing: deploytarget.Routing{BasePath: &base, UnmatchedPaths: deploytarget.ServeIndex},
		Files: []deploytarget.File{{Path: "/index.html", Body: []byte("<h1>Go release</h1>")},
			{Path: "/assets/go ör.js", Body: []byte("void 0")}}}
}

func TestStorageClientTimeoutsAndCredentialRedaction(t *testing.T) {
	started := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, request *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-request.Context().Done()
	}))
	t.Cleanup(server.Close)
	config := Config{Bucket: "go-config-bucket", PublicBaseURL: "https://example.test", Endpoint: server.URL,
		PathStyle: true, AccessKeyID: "go-fixture-id", SecretAccessKey: "go-fixture-key", SessionToken: "go-fixture-token",
		ConnectTimeout: 3 * time.Second, SocketTimeout: 80 * time.Millisecond}
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal("the deployment configuration could not be encoded")
	}
	for _, format := range []string{string(data), fmt.Sprintf("%+v", config), fmt.Sprintf("%#v", config)} {
		if strings.Contains(format, "go-fixture-") {
			t.Fatal("deployment configuration disclosed a credential")
		}
	}
	provider, err := New(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	client := provider.client.(*native.Client)
	transport := client.Options().HTTPClient.(*http.Client).Transport.(*http.Transport)
	if transport.TLSHandshakeTimeout != config.ConnectTimeout || transport.ResponseHeaderTimeout != config.SocketTimeout {
		t.Fatal("connection and inactivity budgets were not passed to the storage transport")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	request, done := provider.requestContext(ctx)
	defer done()
	outer, _ := ctx.Deadline()
	if inner, ok := request.Deadline(); !ok || !outer.Equal(inner) {
		t.Fatal("the native transport added a total time cap")
	}
	_, err = client.HeadObject(request, &native.HeadObjectInput{Bucket: aws.String(config.Bucket), Key: aws.String("go-stalled")},
		func(options *native.Options) { options.Retryer = aws.NopRetryer{} })
	var timeout net.Error
	if !errors.As(err, &timeout) || !timeout.Timeout() || ctx.Err() != nil || len(started) != 1 {
		t.Fatal("the storage transport did not stop a stalled live connection")
	}
	config.SocketTimeout = -time.Second
	if _, err := New(t.Context(), config); err == nil {
		t.Fatal("a negative inactivity timeout was accepted")
	}
}

func TestStaticDeploymentProtocol(t *testing.T) {
	mock := &recordingClient{objects: make(map[string]stored)}
	provider, err := New(t.Context(), Config{Bucket: "go-test-bucket", PublicBaseURL: "https://example.test/go-files/", Prefix: testPrefix, Client: mock,
		Clock: func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }})
	if err != nil {
		t.Fatal(err)
	}
	base := "wrong/base"
	for _, req := range []deploytarget.Request{
		{SiteID: "../../go", ReleaseID: "go-invalid"},
		{SiteID: "go-site", ReleaseID: "go-invalid", Files: []deploytarget.File{{Path: "/a//b"}}},
		{SiteID: "go-site", ReleaseID: "go-invalid", Files: []deploytarget.File{{Path: "/assets/a.txt"}}},
		{SiteID: "go-site", ReleaseID: "go-invalid", Files: []deploytarget.File{{Path: "/index.html"}}, Routing: deploytarget.Routing{BasePath: &base}},
		{SiteID: "go-site", ReleaseID: "go-invalid", Files: []deploytarget.File{{Path: "/index.html"}, {Path: "/index.html"}}},
	} {
		if _, err := provider.Deploy(t.Context(), req); !errors.Is(err, deploytarget.ErrInput) || len(mock.puts) != 0 {
			t.Fatal("an invalid build reached the object store")
		}
	}
	request := sample("go-a")
	phases := 0
	request.OnPhase = func(phase deploytarget.Phase) error {
		if phase == deploytarget.Publishing {
			phases++
		}
		return errors.New("reporting unavailable")
	}
	request.Log = func(string) error { return errors.New("reporting unavailable") }
	mock.dropAck = "go-deploy/go-site/go-a/manifest.json"
	released, err := provider.Deploy(t.Context(), request)
	if err != nil || phases != 1 || released.FileCount != 2 || released.Bytes != 25 || released.URL != nil ||
		released.Origin.FilesBaseURL != "https://example.test/go-files/go-deploy/go-site/go-a/files/" ||
		released.Origin.ManifestURL != "https://example.test/go-files/go-deploy/go-site/go-a/manifest.json" {
		t.Fatalf("valid deploy did not survive lost manifest acknowledgement: %+v, %v", released, err)
	}
	if last := mock.puts[len(mock.puts)-1]; !strings.HasSuffix(last, "/manifest.json") {
		t.Fatal("deployment published its manifest before all assets")
	}
	manifestKey := "go-deploy/go-site/go-a/manifest.json"
	assertStaticManifest(t, mock.objects[manifestKey].body, request)
	if mock.objects[manifestKey].cache != immutable || mock.objects["go-deploy/go-site/go-a/files/index.html"].mime != "text/html; charset=utf-8" ||
		provider.publicURL("go-deploy/go-site/go-a/files/assets/go ör.js") != "https://example.test/go-files/go-deploy/go-site/go-a/files/assets/go%20%C3%B6r.js" ||
		provider.publicURL("go-deploy/go-site/go-a/files/go!~*'()+%#.js") != "https://example.test/go-files/go-deploy/go-site/go-a/files/go!~*'()%2B%25%23.js" {
		t.Fatal("immutable cache or public file URL contract failed")
	}
	request.Files[0].Body = []byte("must not overwrite")
	if _, err := provider.Deploy(t.Context(), request); !errors.Is(err, deploytarget.ErrExists) || string(mock.objects["go-deploy/go-site/go-a/files/index.html"].body) != "<h1>Go release</h1>" {
		t.Fatal("a duplicate deployment modified a completed release")
	}
	failed := sample("go-failure")
	mock.reject = "go-deploy/go-site/go-failure/files/index.html"
	if _, err := provider.Deploy(t.Context(), failed); !errors.Is(err, deploytarget.ErrRemote) || len(mock.objects) != 3 {
		t.Fatalf("failed deployment did not clean up only its own files: %v", err)
	}
	other := sample("go-external-collision")
	mock.foreignOnPut = "go-deploy/go-site/go-external-collision/files/index.html"
	if _, err := provider.Deploy(t.Context(), other); !errors.Is(err, deploytarget.ErrExists) || string(mock.objects[mock.foreignOnPut].body) != "go-existing" {
		t.Fatal("rollback removed an asset created by another writer")
	}
	mock.foreignOnPut, mock.reject = "", ""
	if _, err := provider.Deploy(t.Context(), sample("go-b")); err != nil {
		t.Fatal(err)
	}
	mock.smallPages = true
	if err := provider.Remove(t.Context(), "go-site", deploytarget.RemoveOptions{KeepReleaseIDs: []string{"go-a"}}); err != nil || len(mock.objects) != 3 {
		t.Fatalf("paginated collection failed to preserve prior release: %v", err)
	}
	if err := provider.Remove(t.Context(), "go-site", deploytarget.RemoveOptions{}); err != nil || len(mock.objects) != 0 {
		t.Fatalf("full collection left deployment records: %v", err)
	}
	if err := provider.Remove(t.Context(), "go-site", deploytarget.RemoveOptions{}); err != nil {
		t.Fatal("empty site removal was not idempotent")
	}
}

func TestAssetPathAndContentTypeContract(t *testing.T) {
	for _, test := range []struct {
		path, problem string
	}{
		{"index.html", `must start with "/"`},
		{"/" + strings.Repeat("🍏", 400), "is longer than 800 characters"},
		{"/assets/", "names a directory, not a file"},
		{`/assets\script.js`, "contains a backslash"},
		{"/go\n.js", "contains a control character"},
		{"/assets/../index.html", `contains an empty, "." or ".." segment`},
		{"/assets//script.js", `contains an empty, "." or ".." segment`},
	} {
		if err := InvalidSitePath(test.path); !errors.Is(err, deploytarget.ErrInput) || err.Error() != test.problem {
			t.Errorf("asset path reported %v, want %s", err, test.problem)
		}
	}
	if err := InvalidSitePath("/" + strings.Repeat("🍏", 399) + "a"); err != nil {
		t.Fatal("a path of exactly 800 UTF-16 code units was rejected")
	}
	for _, test := range []struct {
		path, override, mediaType string
	}{
		{"/assets/Go.JS", "", "text/javascript; charset=utf-8"},
		{"/assets/Go.JS/", "", "application/octet-stream"},
		{"/assets/.json", "", "application/octet-stream"},
		{"/assets/go.webmanifest", "\t \uFEFF", "application/manifest+json"},
		{"/assets/go.txt", " application/x-go ", "application/x-go"},
	} {
		if got := ContentTypeFor(test.path, test.override); got != test.mediaType {
			t.Errorf("content type for %s = %s, want %s", test.path, got, test.mediaType)
		}
	}
}

func assertStaticManifest(t *testing.T, data []byte, request deploytarget.Request) {
	t.Helper()
	var manifest deploytarget.Manifest
	if err := json.Unmarshal(data, &manifest); err != nil || manifest.Format != deploytarget.StaticManifestFormat || manifest.SiteID != request.SiteID ||
		manifest.ReleaseID != request.ReleaseID || manifest.Routing.UnmatchedPaths != deploytarget.ServeIndex || manifest.Routing.BasePath == nil || *manifest.Routing.BasePath != "/go-site" ||
		len(manifest.Files) != len(request.Files) || manifest.PublishedAt == "" {
		t.Fatalf("published manifest has the wrong public shape: %+v", manifest)
	}
	for _, file := range request.Files {
		entry := manifest.Files[file.Path]
		digest := sha256.Sum256(file.Body)
		if entry.ETag != hex.EncodeToString(digest[:16]) || entry.Size != int64(len(file.Body)) {
			t.Fatal("manifest digest or byte count differed from the stored assets")
		}
	}
}

func TestConcurrentReleaseReservationAndCancellation(t *testing.T) {
	entered, unblock := make(chan struct{}), make(chan struct{})
	mock := &recordingClient{objects: make(map[string]stored), before: func(key string) {
		if key == "go-deploy/go-site/go-active/files/index.html" {
			close(entered)
			<-unblock
		}
	}}
	provider, err := New(t.Context(), Config{Bucket: "go-test-bucket", PublicBaseURL: "https://example.test", Prefix: testPrefix, Concurrency: 1, Client: mock})
	if err != nil {
		t.Fatal(err)
	}
	request := sample("go-active")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, err := provider.Deploy(ctx, request)
		done <- err
	}()
	<-entered
	if _, err := provider.Deploy(t.Context(), request); !errors.Is(err, deploytarget.ErrBusy) {
		t.Error("an active release admitted a second publisher")
	}
	if err := provider.Remove(t.Context(), request.SiteID, deploytarget.RemoveOptions{}); !errors.Is(err, deploytarget.ErrBusy) {
		t.Error("garbage collection deleted an in-flight publish")
	}
	cancel()
	close(unblock)
	if err := <-done; !errors.Is(err, deploytarget.ErrCancelled) || len(mock.objects) != 0 {
		t.Fatalf("cancelled deployment leaked incomplete objects: %v", err)
	}
}

type stored struct {
	body        []byte
	mime, cache string
	metadata    map[string]string
}

type recordingClient struct {
	mu              sync.Mutex
	objects         map[string]stored
	puts            []string
	dropAck, reject string
	foreignOnPut    string
	before          func(string)
	smallPages      bool
}

func (c *recordingClient) PutObject(ctx context.Context, req *native.PutObjectInput, _ ...func(*native.Options)) (*native.PutObjectOutput, error) {
	key := aws.ToString(req.Key)
	if c.before != nil {
		c.before(key)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !strings.HasPrefix(key, testPrefix) || aws.ToString(req.IfNoneMatch) != "*" {
		return nil, errors.New("unscoped or unconditional test write")
	}
	if key == c.foreignOnPut {
		c.objects[key] = stored{body: []byte("go-existing")}
	}
	if _, exists := c.objects[key]; exists {
		return nil, &smithy.GenericAPIError{Code: "PreconditionFailed"}
	}
	if key == c.reject {
		return nil, errors.New("simulated object-store refusal")
	}
	body, err := io.ReadAll(req.Body)
	if err != nil {
		return nil, err
	}
	c.objects[key] = stored{body: body, mime: aws.ToString(req.ContentType), cache: aws.ToString(req.CacheControl), metadata: req.Metadata}
	c.puts = append(c.puts, key)
	if key == c.dropAck || ctx.Err() != nil {
		return nil, errors.New("simulated lost acknowledgement after a committed write")
	}
	return &native.PutObjectOutput{}, nil
}

func (c *recordingClient) HeadObject(_ context.Context, req *native.HeadObjectInput, _ ...func(*native.Options)) (*native.HeadObjectOutput, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	value, ok := c.objects[aws.ToString(req.Key)]
	if !ok {
		return nil, &smithy.GenericAPIError{Code: "NotFound"}
	}
	return &native.HeadObjectOutput{Metadata: value.metadata}, nil
}

func (c *recordingClient) ListObjectsV2(_ context.Context, req *native.ListObjectsV2Input, _ ...func(*native.Options)) (*native.ListObjectsV2Output, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prefix, after := aws.ToString(req.Prefix), aws.ToString(req.ContinuationToken)
	if !strings.HasPrefix(prefix, testPrefix) {
		return nil, errors.New("unscoped test listing")
	}
	var matching []string
	for key := range c.objects {
		if key > after && strings.HasPrefix(key, prefix) {
			matching = append(matching, key)
		}
	}
	sort.Strings(matching)
	out := &native.ListObjectsV2Output{}
	if c.smallPages && len(matching) > 2 {
		matching = matching[:2]
		out.IsTruncated = aws.Bool(true)
		out.NextContinuationToken = aws.String(matching[1])
	}
	for _, key := range matching {
		out.Contents = append(out.Contents, types.Object{Key: aws.String(key)})
	}
	return out, nil
}

func (c *recordingClient) DeleteObjects(_ context.Context, req *native.DeleteObjectsInput, _ ...func(*native.Options)) (*native.DeleteObjectsOutput, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, object := range req.Delete.Objects {
		key := aws.ToString(object.Key)
		if !strings.HasPrefix(key, testPrefix) {
			return nil, errors.New("unscoped test deletion")
		}
		delete(c.objects, key)
	}
	return &native.DeleteObjectsOutput{}, nil
}

func TestMinIODeployTargetLive(t *testing.T) {
	endpoint, key, secret := os.Getenv("DEPLOY_TARGET_S3_ENDPOINT"), os.Getenv("DEPLOY_TARGET_S3_ACCESS_KEY_ID"), os.Getenv("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY")
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Hostname() == "" || key == "" || secret == "" {
		t.Skip("requires the configured local MinIO endpoint and credential bindings")
	}
	ip := net.ParseIP(parsed.Hostname())
	if !strings.EqualFold(parsed.Hostname(), "localhost") && (ip == nil || !ip.IsLoopback()) {
		t.Skip("MinIO deploy tests use an isolated loopback service")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	bucket := "go-deploy-" + strings.ToLower(rand.Text())
	region := os.Getenv("DEPLOY_TARGET_S3_REGION")
	if region == "" {
		region = "us-east-1"
	}
	client, err := uploads.Client(ctx, uploads.Config{Region: region, Endpoint: endpoint, PathStyle: true, AccessKeyID: key, SecretAccessKey: secret})
	if err != nil {
		t.Fatal("could not initialize isolated MinIO client")
	}
	if _, err = client.CreateBucket(ctx, &native.CreateBucketInput{Bucket: aws.String(bucket)}); err != nil {
		t.Fatalf("could not create isolated MinIO deploy bucket (%T)", err)
	}
	backend, err := New(ctx, Config{Bucket: bucket, PublicBaseURL: strings.TrimRight(endpoint, "/") + "/" + bucket, Prefix: testPrefix, Client: client})
	if err != nil {
		t.Fatal("could not configure isolated MinIO deploy target")
	}
	var registry, separate bond.Registry
	const target = "go-minio"
	if _, err := deploytarget.RequireProvider(&registry, target); !errors.Is(err, deploytarget.ErrProvider) {
		t.Fatal("missing deploy target did not return the typed configuration error")
	}
	if err := deploytarget.SetProvider(&registry, target, backend); err != nil {
		t.Fatal(err)
	}
	provider, err := deploytarget.RequireProvider(&registry, target)
	if err != nil || provider.Hosts() != deploytarget.StaticFiles || !deploytarget.HasProvider(&registry, target) || deploytarget.HasProvider(&separate, target) {
		t.Fatal("deployment target did not stay scoped to its named application bond")
	}
	providers, err := deploytarget.ListProviders(&registry)
	if err != nil || len(providers) != 1 || providers[target] != backend {
		t.Fatal("deployment target was not returned by the registry listing")
	}
	defer func() {
		clean, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := provider.Remove(clean, "go-site", deploytarget.RemoveOptions{}); err != nil {
			t.Error("could not remove isolated MinIO site")
		}
		if _, err := client.DeleteBucket(clean, &native.DeleteBucketInput{Bucket: aws.String(bucket)}); err != nil {
			t.Error("isolated MinIO bucket was not empty or removable")
		}
	}()
	read := func(key string) ([]byte, string, string) {
		t.Helper()
		output, err := client.GetObject(ctx, &native.GetObjectInput{Bucket: aws.String(bucket), Key: aws.String(key)}, checksum)
		if err != nil {
			t.Fatalf("could not load deployed fixture (%T)", err)
		}
		defer output.Body.Close()
		data, err := io.ReadAll(io.LimitReader(output.Body, 1<<20))
		if err != nil {
			t.Fatal("could not read deployed fixture bytes")
		}
		return data, aws.ToString(output.ContentType), aws.ToString(output.CacheControl)
	}
	older := sample("go-a")
	first, err := provider.Deploy(ctx, older)
	if err != nil {
		t.Fatalf("could not publish isolated MinIO static release: %v", err)
	}
	if !strings.Contains(first.Origin.ManifestURL, "/go-deploy/go-site/go-a/manifest.json") {
		t.Fatal("published origin does not point to the isolated release")
	}
	manifest, mime, cache := read("go-deploy/go-site/go-a/manifest.json")
	assertStaticManifest(t, manifest, older)
	if mime != "application/json; charset=utf-8" || cache != immutable {
		t.Fatal("MinIO did not serve the described manifest headers")
	}
	body, mime, _ := read("go-deploy/go-site/go-a/files/assets/go ör.js")
	if string(body) != "void 0" || mime != "text/javascript; charset=utf-8" {
		t.Fatal("MinIO stored a different static asset")
	}
	if _, err := provider.Deploy(ctx, older); !errors.Is(err, deploytarget.ErrExists) {
		t.Fatal("MinIO existing release was mutable")
	}
	cancellable := sample("go-cancel")
	calls := 0
	cancellable.IsCancelled = func() bool { calls++; return calls == len(cancellable.Files)+2 }
	if _, err := provider.Deploy(ctx, cancellable); !errors.Is(err, deploytarget.ErrCancelled) {
		t.Fatal("MinIO publish ignored explicit cooperative cancellation")
	}
	if keys, err := backend.list(ctx, "go-deploy/go-site/go-cancel/"); err != nil || len(keys) != 0 {
		t.Fatal("MinIO cancelled deploy left release objects")
	}
	if _, err := provider.Deploy(ctx, sample("go-b")); err != nil {
		t.Fatal("second isolated release failed")
	}
	if err := provider.Remove(ctx, "go-site", deploytarget.RemoveOptions{KeepReleaseIDs: []string{"go-a"}}); err != nil {
		t.Fatal("MinIO release collection failed")
	}
	remaining, err := backend.list(ctx, "go-deploy/go-site/")
	if err != nil || len(remaining) != 3 {
		t.Fatal("MinIO release collection left incomplete or extra objects")
	}
	for _, key := range remaining {
		if !strings.HasPrefix(key, "go-deploy/go-site/go-a/") {
			t.Fatal("release collection modified the preserved deployment")
		}
	}
}
