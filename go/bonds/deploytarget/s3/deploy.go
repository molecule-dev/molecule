package s3

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"golang.org/x/sync/errgroup"

	"github.com/molecule-dev/molecule/go/core/deploytarget"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func (p *Provider) Deploy(ctx context.Context, req deploytarget.Request) (release deploytarget.Release, resultErr error) {
	root, manifest, size, err := p.validate(req)
	if err != nil {
		return release, err
	}
	if err := cancelled(ctx, req); err != nil {
		return release, err
	}
	token := uuid.New()
	lock := root + lockFilename
	if err := p.claim(ctx, lock, token); err != nil {
		return release, err
	}
	uncertain := false
	defer func() {
		if uncertain {
			return
		}
		cleanup, done := cleanupContext(ctx)
		defer done()
		if err := p.deleteOwned(cleanup, token, []string{lock}); err != nil {
			if resultErr != nil {
				resultErr = errors.Join(resultErr, err)
			}
			log(req, "Could not release the deployment reservation")
		}
	}()
	keys, err := p.list(ctx, root)
	if err != nil {
		return release, err
	}
	for _, key := range keys {
		if key != lock {
			return release, deploytarget.ErrExists
		}
	}
	if req.OnPhase != nil {
		_ = req.OnPhase(deploytarget.Publishing)
	}
	log(req, fmt.Sprintf("Uploading %d files (%d bytes)", len(req.Files), size))
	attempted, err := p.uploadFiles(ctx, req, root, token, manifest)
	abandon := func(err error) error {
		cleanup, done := cleanupContext(ctx)
		defer done()
		return errors.Join(err, p.deleteOwned(cleanup, token, attempted))
	}
	if err != nil {
		return release, abandon(err)
	}
	if err := cancelled(ctx, req); err != nil {
		return release, abandon(err)
	}
	manifest.PublishedAt = p.clock().UTC().Format("2006-01-02T15:04:05.000Z")
	body, err := json.Marshal(manifest)
	if err != nil {
		return release, abandon(deploytarget.ErrInput)
	}
	manifestKey := root + manifestFile
	if err := p.put(ctx, manifestKey, token, "application/json; charset=utf-8", immutable, body); err != nil {
		recovery, done := cleanupContext(ctx)
		defer done()
		switch p.owner(recovery, manifestKey, token) {
		case ours:
			// The complete release exists even if the request lost its acknowledgement.
		case absent:
			return release, abandon(err)
		case foreign:
			return release, deploytarget.ErrExists
		default:
			// The manifest might already be serving, so retain every staged object.
			uncertain = true
			return release, errors.Join(err, deploytarget.ErrCleanup)
		}
	}
	return deploytarget.Release{Target: p.name, SiteID: req.SiteID, ReleaseID: req.ReleaseID,
		Origin:  deploytarget.Origin{Kind: string(deploytarget.StaticFiles), FilesBaseURL: p.publicURL(root + "files/"), ManifestURL: p.publicURL(manifestKey)},
		Routing: manifest.Routing, FileCount: len(req.Files), Bytes: size}, nil
}

func (p *Provider) uploadFiles(ctx context.Context, req deploytarget.Request, root, token string, manifest deploytarget.Manifest) ([]string, error) {
	group, workers := errgroup.WithContext(ctx)
	jobs := make(chan int)
	attempted := make([]string, len(req.Files))
	for range min(p.concurrency, len(req.Files)) {
		group.Go(func() error {
			for i := range jobs {
				file := req.Files[i]
				key := root + "files" + file.Path
				attempted[i] = key
				if err := p.put(workers, key, token, manifest.Files[file.Path].ContentType, immutable, file.Body); err != nil {
					return err
				}
			}
			return nil
		})
	}
	group.Go(func() error {
		defer close(jobs)
		for i := range req.Files {
			if err := cancelled(ctx, req); err != nil {
				return err
			}
			select {
			case jobs <- i:
			case <-workers.Done():
				return nil
			}
		}
		return nil
	})
	err := group.Wait()
	keys := attempted[:0]
	for _, key := range attempted {
		if key != "" {
			keys = append(keys, key)
		}
	}
	return keys, err
}

func (p *Provider) Remove(ctx context.Context, siteID string, options deploytarget.RemoveOptions) error {
	if !idPattern.MatchString(siteID) {
		return deploytarget.ErrInput
	}
	keep := make(map[string]bool, len(options.KeepReleaseIDs))
	for _, id := range options.KeepReleaseIDs {
		if !idPattern.MatchString(id) {
			return deploytarget.ErrInput
		}
		keep[id] = true
	}
	prefix := p.prefix + siteID + "/"
	keys, err := p.list(ctx, prefix)
	if err != nil {
		return err
	}
	seen := make(map[string]bool)
	var ids []string
	for _, key := range keys {
		id, _, found := strings.Cut(strings.TrimPrefix(key, prefix), "/")
		if !found || !idPattern.MatchString(id) {
			return deploytarget.ErrRemote
		}
		if !keep[id] && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	for _, id := range ids {
		err = errors.Join(err, p.removeRelease(ctx, prefix+id+"/"))
	}
	return err
}

func (p *Provider) removeRelease(ctx context.Context, root string) (result error) {
	token := uuid.New()
	lock := root + lockFilename
	if err := p.claim(ctx, lock, token); err != nil {
		return err
	}
	defer func() {
		cleanup, done := cleanupContext(ctx)
		defer done()
		result = errors.Join(result, p.deleteOwned(cleanup, token, []string{lock}))
	}()
	keys, err := p.list(ctx, root)
	if err != nil {
		return err
	}
	assets := make([]string, 0, len(keys))
	for _, key := range keys {
		switch key {
		case lock:
		case root + manifestFile:
			if err := p.deleteKeys(ctx, []string{key}); err != nil {
				return err
			}
		default:
			assets = append(assets, key)
		}
	}
	return p.deleteKeys(ctx, assets)
}

func (p *Provider) claim(ctx context.Context, lock, token string) error {
	err := p.put(ctx, lock, token, "text/plain; charset=utf-8", "no-store", nil)
	if errors.Is(err, deploytarget.ErrExists) {
		return deploytarget.ErrBusy
	}
	return err
}

func cancelled(ctx context.Context, req deploytarget.Request) error {
	if ctx.Err() != nil {
		return errors.Join(deploytarget.ErrCancelled, ctx.Err())
	}
	if req.IsCancelled != nil && req.IsCancelled() {
		return deploytarget.ErrCancelled
	}
	return nil
}

func log(req deploytarget.Request, message string) {
	if req.Log != nil {
		_ = req.Log(message)
	}
}
