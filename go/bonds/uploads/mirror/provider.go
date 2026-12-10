// Package mirror stores uploads on multiple named providers.
package mirror

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/uploads/internal/stream"
	"github.com/molecule-dev/molecule/go/core/uploads"
)

type Target struct {
	Name     string
	Storage  uploads.Provider
	Optional bool
}

type TargetInfo struct {
	Name     string `json:"name"`
	Required bool   `json:"required"`
}

type Failure struct {
	Target    string
	Operation string
	cause     error
}

func (e *Failure) Error() string {
	return fmt.Sprintf("uploads mirror: %s failed for %q", e.Operation, e.Target)
}
func (e *Failure) Unwrap() error { return e.cause }

type Config struct {
	Targets         []Target
	OnTargetFailure func(Failure)
	MaxBytes        int64
	TempDir         string
}

type Provider struct {
	config Config
	order  map[string]int
}

var _ uploads.Provider = (*Provider)(nil)
var _ uploads.Aborter = (*Provider)(nil)

var (
	ErrUnknownTarget = errors.New("uploads mirror: target is no longer configured")
	ErrNotCommitted  = errors.New("uploads mirror: target did not commit a valid file")
)

func New(config Config) (*Provider, error) {
	if len(config.Targets) == 0 || len(config.Targets) > maxTargets || config.MaxBytes < 0 || config.MaxBytes >= 1<<50 {
		return nil, errors.New("uploads mirror: targets and valid upload size limit are required")
	}
	if config.MaxBytes == 0 {
		config.MaxBytes = stream.DefaultMaxBytes
	}
	config.Targets = slices.Clone(config.Targets)
	order := make(map[string]int, len(config.Targets))
	for i, target := range config.Targets {
		if !targetName.MatchString(target.Name) || target.Storage == nil {
			return nil, errors.New("uploads mirror: invalid target name or provider")
		}
		if _, seen := order[target.Name]; seen {
			return nil, errors.New("uploads mirror: target names must be unique")
		}
		order[target.Name] = i
	}
	return &Provider{config: config, order: order}, nil
}

func (p *Provider) Targets() []TargetInfo {
	targets := make([]TargetInfo, len(p.config.Targets))
	for i, target := range p.config.Targets {
		targets[i] = TargetInfo{Name: target.Name, Required: !target.Optional}
	}
	return targets
}

func (p *Provider) report(target, operation string, err error) (failure *Failure) {
	failure = &Failure{Operation: operation, Target: target, cause: err}
	if p.config.OnTargetFailure != nil {
		defer func() { _ = recover() }()
		p.config.OnTargetFailure(*failure)
	}
	return failure
}

func (p *Provider) target(name string) (Target, bool) {
	index, ok := p.order[name]
	if !ok {
		return Target{}, false
	}
	return p.config.Targets[index], true
}

func (p *Provider) copies(id string, preferConfigOrder bool) ([]Copy, error) {
	copies, composite := ParseID(id)
	if !composite {
		if strings.HasPrefix(id, IDPrefix) || !validID(id) {
			return nil, ErrInvalidID
		}
		copies = make([]Copy, len(p.config.Targets))
		for i, target := range p.config.Targets {
			copies[i] = Copy{Target: target.Name, ID: id}
		}
		return copies, nil
	}
	if preferConfigOrder {
		slices.SortStableFunc(copies, func(a, b Copy) int {
			order := func(name string) int {
				if index, ok := p.order[name]; ok {
					return index
				}
				return len(p.order)
			}
			return cmp.Compare(order(a.Target), order(b.Target))
		})
	}
	return copies, nil
}

type writeResult struct {
	file uploads.File
	err  error
}

func callTarget[T any](operation string, call func() (T, error)) (value T, err error) {
	defer func() {
		if recover() != nil {
			err = fmt.Errorf("uploads mirror: target %s failed", operation)
		}
	}()
	return call()
}

func (p *Provider) Upload(ctx context.Context, input uploads.Input) (uploads.File, error) {
	if err := ctx.Err(); err != nil {
		return uploads.File{}, errors.Join(uploads.ErrAborted, err)
	}
	source, err := os.CreateTemp(p.config.TempDir, "molecule-mirror-*")
	if err != nil {
		return uploads.File{}, errors.New("uploads mirror: could not stage source data")
	}
	defer os.Remove(source.Name())
	defer source.Close()
	size, err := stream.Copy(ctx, source, input, p.config.MaxBytes)
	if err != nil {
		return uploads.File{}, err
	}
	ctxWrite, abort := context.WithCancel(ctx)
	defer abort()
	stored := make([]writeResult, len(p.config.Targets))
	var writes sync.WaitGroup
	for i, target := range p.config.Targets {
		writes.Go(func() {
			input := input
			input.Body = io.NewSectionReader(source, 0, size)
			file, err := callTarget("upload", func() (uploads.File, error) { return target.Storage.Upload(ctxWrite, input) })
			if err == nil && (!file.Uploaded || !validID(file.ID)) {
				err = ErrNotCommitted
			}
			stored[i] = writeResult{file: file, err: err}
			if err != nil && !target.Optional {
				abort()
			}
		})
	}
	writes.Wait()
	var required, allFailures error
	var copies []Copy
	for i, result := range stored {
		target := p.config.Targets[i]
		if result.err != nil {
			failure := p.report(target.Name, "upload", result.err)
			allFailures = errors.Join(allFailures, failure)
			if !target.Optional {
				required = errors.Join(required, failure)
			}
			continue
		}
		size = max(size, result.file.Size)
		copies = append(copies, Copy{Target: target.Name, ID: result.file.ID})
	}
	if ctx.Err() != nil {
		required = errors.Join(required, uploads.ErrAborted, ctx.Err())
	}
	if required != nil {
		return uploads.File{}, errors.Join(required, p.cleanup(ctx, stored, true))
	}
	if len(copies) == 0 {
		return uploads.File{}, errors.Join(ErrNotCommitted, allFailures, p.cleanup(ctx, stored, true))
	}
	id, err := EncodeID(copies)
	if err != nil {
		return uploads.File{}, errors.Join(err, p.cleanup(ctx, stored, true))
	}
	_ = p.cleanup(ctx, stored, false)
	if err := ctx.Err(); err != nil {
		return uploads.File{}, errors.Join(uploads.ErrAborted, err, p.cleanup(ctx, stored, true))
	}
	return stream.File(id, input, size), nil
}

func (p *Provider) cleanup(ctx context.Context, writes []writeResult, failed bool) error {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var copies []Copy
	for i, write := range writes {
		if !validID(write.file.ID) || !failed && write.err == nil {
			continue
		}
		copies = append(copies, Copy{Target: p.config.Targets[i].Name, ID: write.file.ID})
	}
	return p.removeCopies(cleanup, copies, "abort", true)
}

func (p *Provider) Get(ctx context.Context, id string) (io.ReadCloser, error) {
	copies, err := p.copies(id, true)
	if err != nil {
		return nil, err
	}
	var firstFailure error
	for _, copy := range copies {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		target, ok := p.target(copy.Target)
		var read io.ReadCloser
		err := ErrUnknownTarget
		if ok {
			read, err = callTarget("get", func() (io.ReadCloser, error) { return target.Storage.Get(ctx, copy.ID) })
		}
		if err == nil && read != nil {
			return read, nil
		}
		if read != nil {
			_ = read.Close()
		}
		if err != nil && !errors.Is(err, uploads.ErrMissing) {
			failure := p.report(copy.Target, "get", err)
			if firstFailure == nil {
				firstFailure = failure
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if firstFailure != nil {
		return nil, firstFailure
	}
	return nil, uploads.ErrMissing
}

func (p *Provider) Delete(ctx context.Context, id string) error {
	return p.deleteCopies(ctx, id, "delete")
}

// Abort removes any copies of an already returned file. Cancel the upload
// context to stop an in-flight Go Upload call.
func (p *Provider) Abort(ctx context.Context, id string) error {
	return p.deleteCopies(ctx, id, "abort")
}

func (p *Provider) deleteCopies(ctx context.Context, id, operation string) error {
	copies, err := p.copies(id, true)
	if err != nil {
		return err
	}
	return errors.Join(p.removeCopies(ctx, copies, operation, false), ctx.Err())
}

func (p *Provider) removeCopies(ctx context.Context, copies []Copy, operation string, reportOptional bool) error {
	type removal struct {
		err      error
		optional bool
	}
	results := make([]removal, len(copies))
	var removals sync.WaitGroup
	for i, copy := range copies {
		target, ok := p.target(copy.Target)
		if !ok {
			results[i].err = ErrUnknownTarget
			continue
		}
		removals.Go(func() {
			defer func() {
				if recover() != nil {
					results[i] = removal{err: errors.New("uploads mirror: target removal failed"), optional: target.Optional}
				}
			}()
			var err error
			if operation == "abort" {
				err = uploads.AbortUpload(ctx, target.Storage, copy.ID)
			} else {
				err = target.Storage.Delete(ctx, copy.ID)
			}
			results[i] = removal{err: err, optional: target.Optional}
		})
	}
	removals.Wait()
	var failures error
	for index, result := range results {
		if result.err != nil && !errors.Is(result.err, uploads.ErrMissing) {
			failure := p.report(copies[index].Target, operation, result.err)
			if reportOptional || !result.optional {
				failures = errors.Join(failures, failure)
			}
		}
	}
	return failures
}

type Location struct {
	Copy
	Present *bool
}

func (l Location) MarshalJSON() ([]byte, error) {
	var present any = "unknown"
	if l.Present != nil {
		present = *l.Present
	}
	return json.Marshal(struct {
		Copy
		Present any `json:"present"`
	}{l.Copy, present})
}

func (p *Provider) Locate(ctx context.Context, id string) ([]Location, error) {
	copies, err := p.copies(id, false)
	if err != nil {
		return nil, err
	}
	locations := make([]Location, len(copies))
	failures := make([]error, len(copies))
	var lookups sync.WaitGroup
	for i, copy := range copies {
		locations[i].Copy = copy
		target, _ := p.target(copy.Target)
		if inspector, ok := target.Storage.(uploads.Inspector); ok {
			lookups.Go(func() {
				present, err := callTarget("head", func() (bool, error) { return inspector.Exists(ctx, copy.ID) })
				if err != nil {
					failures[i] = err
				} else {
					locations[i].Present = &present
				}
			})
		}
	}
	lookups.Wait()
	for i, failure := range failures {
		if failure != nil {
			p.report(copies[i].Target, "head", failure)
		}
	}
	return locations, ctx.Err()
}

func (p *Provider) Ping(ctx context.Context) error {
	var required error
	for _, target := range p.config.Targets {
		if err := target.Storage.Ping(ctx); err != nil && !target.Optional {
			required = errors.Join(required, p.report(target.Name, "ping", err))
		}
	}
	return errors.Join(required, ctx.Err())
}

func (p *Provider) Close() error {
	var failures error
	for _, target := range p.config.Targets {
		if err := target.Storage.Close(); err != nil {
			failures = errors.Join(failures, p.report(target.Name, "close", err))
		}
	}
	return failures
}
