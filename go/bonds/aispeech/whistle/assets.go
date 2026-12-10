package whistle

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

const needleRelease = "https://huggingface.co/Cactus-Compute/needle3/resolve/d6c7d6a2e9655505e0f8e23339356dd1705900eb/wasm/"
const whistleRelease = "https://huggingface.co/Cactus-Compute/whistle/resolve/88cb00eeb8928ddbcd410b491584f938ba030b07/"

var ErrAssets = errors.New("whistle: could not provision verified Needle assets")

type pinnedAsset struct {
	name, url, digest string
	limit             int64
}

var releaseAssets = []pinnedAsset{
	{"needle.js", needleRelease + "needle.js", "a675c66f506a1b6f922d852c0cc0b82a843ce9d0fab6a80a408106f516df126f", 2 << 20},
	{"needle.wasm", needleRelease + "needle.wasm", "7b73d09c17923bf81d6bdb82e19b3c343b8994f83d512ddec52eec9f6b029802", 64 << 20},
	{"whistle.cact", whistleRelease + "whistle.cact", "b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb", 64 << 20},
}

// AssetSource identifies a public HTTPS file and its expected SHA-256 digest.
// An omitted digest keeps the published release's checksum for that asset.
type AssetSource struct {
	URL    string
	SHA256 string
}

// AssetSources overrides the engine, WASM, or weights used for provisioning.
// If only the engine URL is provided, needle.wasm is read from the same folder.
type AssetSources struct {
	Engine  AssetSource
	WASM    AssetSource
	Weights AssetSource
}

// PreparePinnedAssets verifies or downloads the pinned model and engine into
// an application-owned cache. It does not load the model or execute the glue.
func PreparePinnedAssets(ctx context.Context, directory string) (NeedleConfig, error) {
	client := &http.Client{Timeout: 2 * time.Minute, CheckRedirect: checkAssetRedirect}
	return prepareAssets(ctx, directory, client, releaseAssets)
}

// PrepareAssetSources provisions assets from deployment-configured HTTPS sources.
// It checks the content before publishing any file to the cache.
func PrepareAssetSources(ctx context.Context, directory string, sources AssetSources) (NeedleConfig, error) {
	if sources == (AssetSources{}) {
		return PreparePinnedAssets(ctx, directory)
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		DialContext: publicnet.Dial(nil, dialer.DialContext), ForceAttemptHTTP2: true,
		TLSHandshakeTimeout: 15 * time.Second, IdleConnTimeout: 30 * time.Second,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 2 * time.Minute,
		CheckRedirect: func(request *http.Request, previous []*http.Request) error {
			if len(previous) >= 5 || !validAssetURL(request.URL) {
				return ErrAssets
			}
			request.Header.Del("Referer")
			return nil
		},
	}
	return prepareAssetSources(ctx, directory, client, sources)
}

func validAssetURL(address *url.URL) bool {
	return address.Scheme == "https" && address.User == nil && address.Fragment == "" && publicnet.AcceptableHost(address.Hostname())
}

func prepareAssetSources(ctx context.Context, directory string, client *http.Client, sources AssetSources) (NeedleConfig, error) {
	if directory == "" {
		return NeedleConfig{}, ErrInput
	}
	if sources.Engine.URL != "" && sources.WASM.URL == "" {
		engine, err := url.Parse(sources.Engine.URL)
		if err != nil || !validAssetURL(engine) {
			return NeedleConfig{}, ErrInput
		}
		sources.WASM.URL = engine.ResolveReference(&url.URL{Path: "needle.wasm"}).String()
	}
	assets := make([]pinnedAsset, len(releaseAssets))
	identity := sha256.New()
	for i, source := range []AssetSource{sources.Engine, sources.WASM, sources.Weights} {
		asset := releaseAssets[i]
		if source.URL != "" {
			address, err := url.Parse(source.URL)
			if err != nil || !validAssetURL(address) {
				return NeedleConfig{}, ErrInput
			}
			asset.url = address.String()
		}
		if source.SHA256 != "" {
			digest, err := hex.DecodeString(source.SHA256)
			if err != nil || len(digest) != sha256.Size {
				return NeedleConfig{}, ErrInput
			}
			asset.digest = hex.EncodeToString(digest)
		}
		assets[i] = asset
		_, _ = io.WriteString(identity, asset.digest)
	}
	releaseDir := filepath.Join(directory, "go-whistle-"+hex.EncodeToString(identity.Sum(nil)))
	return prepareAssets(ctx, releaseDir, client, assets)
}

func checkAssetRedirect(req *http.Request, previous []*http.Request) error {
	host := strings.ToLower(req.URL.Hostname())
	if len(previous) >= 5 || req.URL.Scheme != "https" || req.URL.User != nil || req.URL.Port() != "" ||
		host != "huggingface.co" && !strings.HasSuffix(host, ".huggingface.co") && !strings.HasSuffix(host, ".hf.co") {
		return ErrAssets
	}
	return nil
}

func prepareAssets(ctx context.Context, directory string, client *http.Client, assets []pinnedAsset) (NeedleConfig, error) {
	if err := ctx.Err(); err != nil {
		return NeedleConfig{}, err
	}
	if directory == "" {
		return NeedleConfig{}, ErrInput
	}
	dir, err := filepath.Abs(directory)
	if err != nil || os.MkdirAll(dir, 0700) != nil {
		return NeedleConfig{}, ErrAssets
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return NeedleConfig{}, ErrAssets
	}
	defer root.Close()
	for _, asset := range assets {
		if err := asset.prepare(ctx, root, client); err != nil {
			return NeedleConfig{}, err
		}
	}
	return NeedleConfig{
		NodeDir: dir, EnginePath: filepath.Join(dir, "needle.js"),
		WASMPath: filepath.Join(dir, "needle.wasm"), WeightsPath: filepath.Join(dir, "whistle.cact"),
	}, nil
}

func (a pinnedAsset) prepare(ctx context.Context, root *os.Root, client *http.Client) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if info, err := root.Lstat(a.name); err == nil && info.Mode().IsRegular() {
		if existing, err := root.Open(a.name); err == nil {
			verified := a.copyVerified(io.Discard, existing)
			_ = existing.Close()
			if verified {
				return nil
			}
		}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, a.url, nil)
	if err != nil {
		return ErrAssets
	}
	response, err := client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrAssets
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.ContentLength > a.limit {
		return ErrAssets
	}
	staged := ".go-whistle-" + rand.Text()
	output, err := root.OpenFile(staged, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return ErrAssets
	}
	defer root.Remove(staged)
	verified := a.copyVerified(output, response.Body)
	closeErr := output.Close()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !verified || closeErr != nil || root.Rename(staged, a.name) != nil {
		return ErrAssets
	}
	return nil
}

func (a pinnedAsset) copyVerified(destination io.Writer, source io.Reader) bool {
	digest := sha256.New()
	size, err := io.Copy(io.MultiWriter(destination, digest), io.LimitReader(source, a.limit+1))
	return err == nil && size > 0 && size <= a.limit && hex.EncodeToString(digest.Sum(nil)) == a.digest
}
