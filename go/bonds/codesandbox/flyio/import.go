package flyio

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/sandboxarchive"
)

const (
	defaultImportMaxBytes        int64 = 128 << 20
	defaultImportMaxArchiveBytes int64 = 128 << 20
	directImportExitTooLarge           = 65
	directImportExitBadMember          = 66
	directImportExitFetchFail          = 75
	extractingMarker                   = "mol-import-extracting"
)

var _ codesandbox.ArchiveImporter = (*sandbox)(nil)
var _ codesandbox.DirectArchiveImporter = (*sandbox)(nil)

// ImportFiles sanitizes a POSIX tar stream and extracts it into destination inside the Fly Machine.
func (s *sandbox) ImportFiles(ctx context.Context, destination string, source io.Reader, options codesandbox.ArchiveOptions) error {
	dest, err := workspace(destination, true)
	if err != nil || source == nil {
		return codesandbox.ErrInput
	}
	maxBytes := options.MaxBytes
	if maxBytes == 0 {
		maxBytes = defaultImportMaxBytes
	}
	if maxBytes < 0 {
		return codesandbox.ErrInput
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 5 * time.Minute
	}
	if timeout < time.Second {
		return codesandbox.ErrInput
	}

	var sanitized bytes.Buffer
	gz := gzip.NewWriter(&sanitized)
	if err := sandboxarchive.Sanitize(ctx, gz, source, maxBytes); err != nil {
		_ = gz.Close()
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}

	if s.provider.store != nil {
		return s.importViaStore(ctx, dest, sanitized.Bytes(), timeout)
	}
	return s.importViaExec(ctx, dest, sanitized.Bytes(), timeout)
}

func (s *sandbox) importViaStore(ctx context.Context, dest string, payload []byte, timeout time.Duration) error {
	store := s.provider.store
	key := store.Prefix() + "imports/" + uuid.NewString() + ".tar.gz"
	if err := store.PutStream(ctx, key, bytes.NewReader(payload), int64(len(payload)), "application/gzip"); err != nil {
		return err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_ = store.Remove(cleanup, []string{key})
	}()

	getURL, err := store.PresignGet(ctx, key, s.provider.templateURLExpiry())
	if err != nil {
		return err
	}
	cmd := fmt.Sprintf(
		`set -euo pipefail; tmp=$(mktemp /tmp/mol-import-XXXXXX.tar.gz); trap 'rm -f "$tmp"' EXIT; `+
			`mkdir -p %s; curl -fsS -o "$tmp" %s; tar -xzf "$tmp" -C %s --no-same-owner --no-same-permissions`,
		shellQuote(dest),
		shellQuote(getURL),
		shellQuote(dest),
	)
	res, err := s.Exec(ctx, cmd, codesandbox.ExecOptions{Timeout: timeout})
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("%w: store-backed archive import exited with %d", codesandbox.ErrUpstream, res.ExitCode)
	}
	return nil
}

func (s *sandbox) importViaExec(ctx context.Context, dest string, payload []byte, timeout time.Duration) error {
	tmpFile := "/workspace/.mol-import-" + uuid.NewString() + ".tgz"
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_, _ = s.Exec(cleanup, "rm -f "+shellQuote(tmpFile), codesandbox.ExecOptions{Timeout: 10 * time.Second})
	}()

	const chunkSize = 6000
	for offset := 0; offset < len(payload); offset += chunkSize {
		encoded := base64.StdEncoding.EncodeToString(payload[offset:min(len(payload), offset+chunkSize)])
		op := ">>"
		if offset == 0 {
			op = ">"
		}
		res, err := s.Exec(ctx, fmt.Sprintf("printf %%s %s | base64 -d %s %s", shellQuote(encoded), op, shellQuote(tmpFile)), codesandbox.ExecOptions{Timeout: 30 * time.Second})
		if err != nil {
			return err
		}
		if res.ExitCode != 0 {
			return fmt.Errorf("%w: staging archive chunk exited with %d", codesandbox.ErrUpstream, res.ExitCode)
		}
	}

	extractCmd := fmt.Sprintf(
		`mkdir -p %s && tar -xzf %s -C %s --no-same-owner --no-same-permissions`,
		shellQuote(dest), shellQuote(tmpFile), shellQuote(dest),
	)
	res, err := s.Exec(ctx, extractCmd, codesandbox.ExecOptions{Timeout: timeout})
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("%w: archive extraction exited with %d", codesandbox.ErrUpstream, res.ExitCode)
	}
	return nil
}

// ImportFilesFrom transfers an archive directly from a SignedArchiveExporter into this Fly Machine.
// Returns (false, nil) only when the transfer could not fetch the source archive before touching
// any destination file; returns a non-nil error if extraction began or validation failed.
func (s *sandbox) ImportFilesFrom(ctx context.Context, targetPath string, source codesandbox.Sandbox, sourcePath string, opts codesandbox.DirectTransferOptions) (bool, error) {
	dest, err := workspace(targetPath, true)
	if err != nil || source == nil {
		return false, codesandbox.ErrInput
	}
	exporter, ok := source.(codesandbox.SignedArchiveExporter)
	if !ok {
		return false, nil
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = defaultImportMaxBytes
	}
	maxArchiveBytes := opts.MaxArchiveBytes
	if maxArchiveBytes <= 0 {
		if s.provider.config.TemplateMaxArchiveBytes > 0 {
			maxArchiveBytes = s.provider.config.TemplateMaxArchiveBytes
		} else {
			maxArchiveBytes = defaultImportMaxArchiveBytes
		}
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}

	lease, err := exporter.ExportArchive(ctx, sourcePath, codesandbox.SignedArchiveOptions{
		ArchiveOptions: codesandbox.ArchiveOptions{MaxBytes: maxBytes, Timeout: timeout},
	})
	if err != nil {
		if errors.Is(err, codesandbox.ErrUnsupported) {
			return false, nil
		}
		return false, err
	}
	defer func() { _ = lease.Close() }()

	if !lease.ExpiresAt().IsZero() && !time.Now().UTC().Before(lease.ExpiresAt()) {
		return false, fmt.Errorf("%w: signed archive lease has already expired", codesandbox.ErrOutput)
	}
	readURL := lease.ReadURL()
	if readURL == "" {
		return false, codesandbox.ErrOutput
	}

	pullURL := readURL
	var stagedKey string
	if s.provider.store != nil {
		key, stagedURL, stageErr := s.stageArchiveFromSignedURL(ctx, readURL, maxArchiveBytes)
		if stageErr != nil {
			// Failed before touching destination: allow caller to fall back to stream copy unless size violated.
			if errors.Is(stageErr, codesandbox.ErrOutput) {
				return false, stageErr
			}
			return false, nil
		}
		stagedKey = key
		pullURL = stagedURL
		defer func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			_ = s.provider.store.Remove(cleanup, []string{stagedKey})
		}()
	}

	// Receiver-bounded download, member validation, marker emission, extraction, and optional afterExtract.
	script := fmt.Sprintf(
		`set -euo pipefail; tmp=$(mktemp /tmp/mol-direct-XXXXXX.tar.gz); trap 'rm -f "$tmp"' EXIT; `+
			`curl -fsS --max-filesize %d -o "$tmp" %s || exit %d; `+
			`size=$(wc -c < "$tmp"); [ "$size" -le %d ] || exit %d; `+
			`tar -tzf "$tmp" | while IFS= read -r entry; do case "$entry" in /*|*../*|..|*/..) exit %d;; esac; done; `+
			`echo %s; `+
			`mkdir -p %s; tar -xzf "$tmp" -C %s --no-same-owner --no-same-permissions`,
		maxArchiveBytes,
		shellQuote(pullURL),
		directImportExitFetchFail,
		maxArchiveBytes,
		directImportExitTooLarge,
		directImportExitBadMember,
		extractingMarker,
		shellQuote(dest),
		shellQuote(dest),
	)
	if strings.TrimSpace(opts.AfterExtract) != "" {
		script += "; " + opts.AfterExtract
	}

	res, err := s.Exec(ctx, script, codesandbox.ExecOptions{Timeout: timeout})
	if err != nil {
		return false, fmt.Errorf("%w: direct archive import exec failed", codesandbox.ErrUpstream)
	}
	touchedDest := strings.Contains(res.Stdout, extractingMarker)
	switch res.ExitCode {
	case 0:
		return true, nil
	case directImportExitFetchFail:
		if !touchedDest {
			return false, nil
		}
		return false, fmt.Errorf("%w: direct archive import failed after touching destination", codesandbox.ErrUpstream)
	case directImportExitTooLarge:
		return false, fmt.Errorf("%w: direct archive exceeded maxArchiveBytes (%d)", codesandbox.ErrOutput, maxArchiveBytes)
	case directImportExitBadMember:
		return false, fmt.Errorf("%w: direct archive contained unsafe member path", codesandbox.ErrOutput)
	default:
		if !touchedDest {
			return false, nil
		}
		return false, fmt.Errorf("%w: direct archive extraction failed with exit code %d", codesandbox.ErrUpstream, res.ExitCode)
	}
}

func (s *sandbox) stageArchiveFromSignedURL(ctx context.Context, signedURL string, maxArchiveBytes int64) (string, string, error) {
	client := &http.Client{
		Timeout: 2 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("redirects are disallowed on signed archive leases")
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, signedURL, nil)
	if err != nil {
		return "", "", codesandbox.ErrInput
	}
	req.Header.Set("Accept-Encoding", "identity")
	resp, err := client.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("%w: failed to fetch signed archive", codesandbox.ErrUpstream)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", "", fmt.Errorf("%w: signed archive fetch returned HTTP %d", codesandbox.ErrUpstream, resp.StatusCode)
	}
	if resp.ContentLength > maxArchiveBytes {
		return "", "", fmt.Errorf("%w: signed archive Content-Length exceeds limit", codesandbox.ErrOutput)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxArchiveBytes+1))
	if err != nil {
		return "", "", fmt.Errorf("%w: reading signed archive failed", codesandbox.ErrUpstream)
	}
	if int64(len(data)) > maxArchiveBytes {
		return "", "", fmt.Errorf("%w: signed archive body exceeds maxArchiveBytes", codesandbox.ErrOutput)
	}
	if resp.ContentLength >= 0 && int64(len(data)) != resp.ContentLength {
		return "", "", fmt.Errorf("%w: signed archive length mismatch", codesandbox.ErrOutput)
	}
	key := s.provider.store.Prefix() + "direct-imports/" + uuid.NewString() + ".tar.gz"
	if err := s.provider.store.PutStream(ctx, key, bytes.NewReader(data), int64(len(data)), "application/gzip"); err != nil {
		return "", "", err
	}
	getURL, err := s.provider.store.PresignGet(ctx, key, s.provider.templateURLExpiry())
	if err != nil {
		_ = s.provider.store.Remove(context.WithoutCancel(ctx), []string{key})
		return "", "", err
	}
	return key, getURL, nil
}
