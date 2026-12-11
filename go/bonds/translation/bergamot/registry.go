package bergamot

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultRecordsURL     = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records"
	DefaultAttachmentsURL = "https://firefox-settings-attachments.cdn.mozilla.net/"
	RuntimeVersion        = "v0.6.0"
	maxFileBytes          = 128 << 20
	maxRecordsBytes       = 4 << 20
	maximumMajor          = 2
	runtimeWASM           = "main-workspace/translations-wasm/05082c31-aee8-4249-9e01-c1865afd7520.wasm"
	runtimeGlue           = "https://raw.githubusercontent.com/mozilla-firefox/firefox/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js"
	wasmHash              = "a3a89d9ad0a4ed8f27bf3e403701b23f5709816f6376438503f2fa5b0182c2dc"
	glueHash              = "faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d"
)

var (
	ErrInput    = errors.New("Bergamot: invalid request or configuration")
	ErrModel    = errors.New("Bergamot: unsupported language pair")
	ErrRegistry = errors.New("Bergamot: could not read the model catalog")
	ErrDownload = errors.New("Bergamot: model or runtime download failed")
	ErrHash     = errors.New("Bergamot: downloaded file did not match its declared digest")
	ErrEngine   = errors.New("Bergamot: local translation engine failed")
	hexSHA256   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	targetAtom  = regexp.MustCompile(`^\s*env\.([[:word:].]+)\s*(==|!=)\s*'([^']*)'\s*$`)
	versionSpec = regexp.MustCompile(`^([0-9]{1,3})\.([0-9]{1,4})$`)
)

type Attachment struct {
	SHA256   string `json:"hash"`
	Size     int64  `json:"size"`
	Location string `json:"location"`
}

type Record struct {
	From       string     `json:"fromLang"`
	To         string     `json:"toLang"`
	Version    string     `json:"version"`
	Role       string     `json:"fileType"`
	Target     string     `json:"filter_expression"`
	Attachment Attachment `json:"attachment"`
}

type modelSet struct {
	from, to, version string
	files             map[string]Attachment
}

func MatchesServer(rule string) bool {
	if strings.TrimSpace(rule) == "" {
		return true
	}
	values := map[string]string{"appinfo.OS": "Linux", "channel": "release"}
	for _, clause := range strings.Split(rule, "||") {
		matched := true
		for _, atom := range strings.Split(clause, "&&") {
			pieces := targetAtom.FindStringSubmatch(atom)
			if len(pieces) != 4 {
				matched = false
				break
			}
			value, ok := values[pieces[1]]
			if !ok || (pieces[2] == "==") != (value == pieces[3]) {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func modelVersion(label string) (int, bool) {
	parts := versionSpec.FindStringSubmatch(label)
	if len(parts) != 3 {
		return 0, false
	}
	major, _ := strconv.Atoi(parts[1])
	minor, _ := strconv.Atoi(parts[2])
	return major*10000 + minor, major > 0 && major <= maximumMajor
}

func selectModel(records []Record, from, to string) (modelSet, bool) {
	versions := make(map[string]modelSet)
	for _, row := range records {
		if row.From != from || row.To != to || !MatchesServer(row.Target) {
			continue
		}
		switch row.Role {
		case "model", "lex", "vocab", "srcvocab", "trgvocab":
		default:
			continue
		}
		if _, okay := modelVersion(row.Version); !okay || !hexSHA256.MatchString(row.Attachment.SHA256) ||
			row.Attachment.Size < 1 || row.Attachment.Size > maxFileBytes || !safeLocation(row.Attachment.Location) {
			continue
		}
		entry, found := versions[row.Version]
		if !found {
			entry = modelSet{from: from, to: to, version: row.Version, files: make(map[string]Attachment)}
			versions[row.Version] = entry
		}
		if _, present := entry.files[row.Role]; !present {
			entry.files[row.Role] = row.Attachment
		}
	}
	var best modelSet
	bestVersion := -1
	for _, entry := range versions {
		_, model := entry.files["model"]
		_, lex := entry.files["lex"]
		_, vocab := entry.files["vocab"]
		_, source := entry.files["srcvocab"]
		_, target := entry.files["trgvocab"]
		value, _ := modelVersion(entry.version)
		if model && lex && (vocab || source && target) && value > bestVersion {
			best, bestVersion = entry, value
		}
	}
	return best, bestVersion >= 0
}

func safeLocation(location string) bool {
	return location != "" && !path.IsAbs(location) && path.Clean(location) == location &&
		!strings.HasPrefix(location, "../") && location != ".." && location != "." &&
		!strings.ContainsAny(location, ":?#%\\\x00\r\n")
}

type modelStore struct {
	config Config
	mu     sync.Mutex
	data   []Record
	loaded time.Time
	flight singleflight.Group
}

func (s *modelStore) records(ctx context.Context) ([]Record, error) {
	load := s.flight.DoChan("records", func() (any, error) {
		s.mu.Lock()
		hit := s.data
		fresh := time.Since(s.loaded) < s.config.RecordsMaxAge
		s.mu.Unlock()
		if fresh && hit != nil {
			return hit, nil
		}
		return s.loadRecords(ctx)
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case result := <-load:
		if result.Err != nil {
			return nil, result.Err
		}
		return result.Val.([]Record), nil
	}
}

func parseRecords(body []byte) ([]Record, error) {
	var envelope struct {
		Records []Record `json:"data"`
	}
	if len(body) > maxRecordsBytes || json.Unmarshal(body, &envelope) != nil || len(envelope.Records) == 0 {
		return nil, ErrRegistry
	}
	return envelope.Records, nil
}

func (s *modelStore) loadRecords(ctx context.Context) ([]Record, error) {
	hash := sha256.Sum256([]byte(s.config.RecordsURL))
	file := filepath.Join(s.config.CacheDir, "records-"+hex.EncodeToString(hash[:])+".json")
	info, stateErr := os.Lstat(file)
	if stateErr == nil && info.Mode().IsRegular() && info.Size() <= maxRecordsBytes && time.Since(info.ModTime()) < s.config.RecordsMaxAge {
		if raw, err := os.ReadFile(file); err == nil {
			if data, err := parseRecords(raw); err == nil {
				return s.storeRecords(data, info.ModTime()), nil
			}
		}
	}
	body, err := s.fetch(ctx, s.config.RecordsURL)
	if err == nil {
		if data, err := parseRecords(body); err == nil {
			if err := writeFile(file, body); err != nil {
				return nil, ErrRegistry
			}
			return s.storeRecords(data, time.Now()), nil
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if stateErr == nil && info.Mode().IsRegular() && info.Size() <= maxRecordsBytes {
		if raw, err := os.ReadFile(file); err == nil {
			if previous, err := parseRecords(raw); err == nil {
				return s.storeRecords(previous, info.ModTime()), nil
			}
		}
	}
	return nil, ErrRegistry
}

func (s *modelStore) storeRecords(records []Record, loaded time.Time) []Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data, s.loaded = records, loaded
	return records
}

func (s *modelStore) ensureModel(ctx context.Context, set modelSet) (Model, error) {
	out := Model{Key: fmt.Sprintf("%s-%s@%s", set.from, set.to, set.version), From: set.from, To: set.to,
		Files: make(map[string]string, len(set.files))}
	for role, file := range set.files {
		remote := s.config.AttachmentsURL + file.Location
		target := filepath.Join(s.config.CacheDir, "models", file.SHA256[:2], file.SHA256)
		local, err := s.getFile(ctx, remote, target, file.SHA256, file.Size)
		if err != nil {
			return Model{}, err
		}
		out.Files[role] = local
	}
	return out, nil
}

func (s *modelStore) runtime(ctx context.Context) (string, string, error) {
	if s.config.WASMPath != "" {
		if !validFile(s.config.WASMPath, wasmHash, 0) || !validFile(s.config.GluePath, glueHash, 0) {
			return "", "", ErrHash
		}
		return s.config.WASMPath, s.config.GluePath, nil
	}
	directory := filepath.Join(s.config.CacheDir, "runtime")
	wasm, err := s.getFile(ctx, s.config.AttachmentsURL+runtimeWASM, filepath.Join(directory, "bergamot-"+RuntimeVersion+".wasm"), wasmHash, 0)
	if err != nil {
		return "", "", err
	}
	glue, err := s.getFile(ctx, runtimeGlue, filepath.Join(directory, "bergamot-"+RuntimeVersion+".js"), glueHash, 0)
	if err != nil {
		return "", "", err
	}
	return wasm, glue, nil
}

func (s *modelStore) getFile(ctx context.Context, remote, target, digest string, size int64) (string, error) {
	fetch := s.flight.DoChan(target, func() (any, error) {
		if validFile(target, digest, size) {
			return target, nil
		}
		body, err := s.fetch(ctx, remote)
		if err != nil {
			return "", err
		}
		hash := sha256.Sum256(body)
		if len(body) == 0 || len(body) > maxFileBytes || size != 0 && int64(len(body)) != size || hex.EncodeToString(hash[:]) != digest {
			return "", ErrHash
		}
		if err := writeFile(target, body); err != nil {
			return "", ErrDownload
		}
		return target, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case result := <-fetch:
		if result.Err != nil {
			return "", result.Err
		}
		return result.Val.(string), nil
	}
}

func (s *modelStore) fetch(ctx context.Context, address string) ([]byte, error) {
	endpoint, err := vendorwire.NewEndpoint(address, 2*time.Minute, s.config.Client)
	if err != nil {
		return nil, ErrDownload
	}
	response, err := endpoint.Do(ctx, httpclient.Request{Method: http.MethodGet})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrDownload
	}
	return response.Body, nil
}

func downloadClient(raw string, client httpclient.Client) error {
	target, err := url.Parse(raw)
	if err != nil || target.Host == "" || target.User != nil || target.RawQuery != "" || target.Fragment != "" || target.ForceQuery {
		return ErrInput
	}
	if _, err := vendorwire.NewEndpoint(raw, 2*time.Minute, client); err != nil {
		return ErrInput
	}
	return nil
}

func newDownloadClient() (httpclient.Client, error) {
	return nethttp.New(nethttp.Config{Timeout: 2 * time.Minute, MaxResponseBytes: maxFileBytes, RejectRedirects: true})
}

func validFile(name, digest string, size int64) bool {
	info, err := os.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > maxFileBytes || size != 0 && info.Size() != size {
		return false
	}
	f, err := os.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	check := sha256.New()
	count, err := io.Copy(check, io.LimitReader(f, maxFileBytes+1))
	return err == nil && count == info.Size() && hex.EncodeToString(check.Sum(nil)) == digest
}

func writeFile(target string, data []byte) error {
	directory := filepath.Dir(target)
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	temp, err := os.CreateTemp(directory, ".molecule-bergamot-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	_, writeErr := temp.Write(data)
	if err := errors.Join(writeErr, temp.Close()); err != nil {
		return err
	}
	return os.Rename(temp.Name(), target)
}
