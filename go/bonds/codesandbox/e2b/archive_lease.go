package e2b

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var _ codesandbox.SignedArchiveExporter = (*handle)(nil)

func (h *handle) ExportArchive(ctx context.Context, name string, options codesandbox.SignedArchiveOptions) (codesandbox.ArchiveReadLease, error) {
	limits, valid := archiveLimits(options.ArchiveOptions)
	name = strings.TrimRight(name, "/")
	if options.MaxSourceBytes == 0 {
		options.MaxSourceBytes = limits.MaxBytes
	}
	if !valid || !validPath(name) || options.MaxSourceBytes < 1 || options.MaxSourceBytes > maxArchiveBytes || limits.Timeout < time.Second {
		return nil, codesandbox.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, limits.Timeout)
	archive := archivePrefix + uuid.New() + ".tar.gz"
	cleanup := func() error {
		cancel()
		return h.removeArchiveScratch(ctx, archive)
	}
	limit := strconv.FormatInt((limits.MaxBytes+1023)/1024, 10)
	quoted := shellQuote(archive)
	command := "umask 077 && bytes=$(du -sb -- " + shellQuote(name) + ") && bytes=${bytes%%[!0-9]*}" +
		" && test \"$bytes\" -le " + strconv.FormatInt(options.MaxSourceBytes, 10) + " && ulimit -f " + limit +
		" && tar -czf " + quoted + " -C " + shellQuote(path.Dir(name)) + " -- " + shellQuote(path.Base(name)) +
		" && test \"$(stat -c %s -- " + quoted + ")\" -le " + strconv.FormatInt(limits.MaxBytes, 10)
	if err := h.runArchiveCommand(ctx, command); err != nil {
		return nil, errors.Join(err, cleanup())
	}
	deadline, _ := ctx.Deadline()
	expires := deadline.UTC().Truncate(time.Second)
	if !expires.After(time.Now()) {
		return nil, errors.Join(context.DeadlineExceeded, cleanup())
	}
	readURL, err := h.signedArchiveURL(archive, expires)
	if err != nil {
		return nil, errors.Join(err, cleanup())
	}
	lease := &archiveLease{readURL: readURL, expires: expires, cleanup: cleanup}
	context.AfterFunc(ctx, func() { _ = lease.Close() })
	return lease, nil
}

func (h *handle) signedArchiveURL(archive string, expires time.Time) (string, error) {
	h.mu.RLock()
	current := h.guest
	h.mu.RUnlock()
	version := strings.SplitN(strings.TrimPrefix(current.version, "v"), ".", 3)
	if current.token == "" || len(version) < 2 {
		return "", codesandbox.ErrUnsupported
	}
	major, majorErr := strconv.Atoi(version[0])
	minor, minorErr := strconv.Atoi(version[1])
	if majorErr != nil || minorErr != nil || major < 0 || minor < 0 {
		return "", codesandbox.ErrUnsupported
	}
	username := ""
	query := url.Values{"path": {archive}, "signature_expiration": {strconv.FormatInt(expires.Unix(), 10)}}
	if major == 0 && minor < 4 {
		username = "user"
		query.Set("username", username)
	}
	// The envd v1 capability binds the file, read operation, principal and expiry.
	signed := archive + ":read:" + username + ":" + current.token + ":" + query.Get("signature_expiration")
	digest := sha256.Sum256([]byte(signed))
	query.Set("signature", "v1_"+base64.RawStdEncoding.EncodeToString(digest[:]))
	result := url.URL{Scheme: "https", Host: envdPort + "-" + h.id + "." + h.provider.config.SandboxDomain, Path: "/files", RawQuery: query.Encode()}
	return result.String(), nil
}

type archiveLease struct {
	readURL  string
	expires  time.Time
	cleanup  func() error
	once     sync.Once
	closeErr error
}

func (lease *archiveLease) ReadURL() string      { return lease.readURL }
func (lease *archiveLease) ExpiresAt() time.Time { return lease.expires }
func (*archiveLease) String() string             { return "E2B archive read lease" }
func (*archiveLease) GoString() string           { return "E2B archive read lease" }

func (lease *archiveLease) Close() error {
	lease.once.Do(func() { lease.closeErr = lease.cleanup() })
	return lease.closeErr
}
