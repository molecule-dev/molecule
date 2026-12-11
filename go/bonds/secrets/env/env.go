// Package env provides layered dotenv files and process environment secrets.
package env

import (
	"bufio"
	"context"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

const fileLimit = 4 << 20

var writeMu sync.Mutex

type Config struct {
	Path     string
	Layers   []string
	Override bool
}

type Provider struct {
	layers   []string
	override bool
}

var _ secrets.Mutable = (*Provider)(nil)
var _ secrets.Synchronizer = (*Provider)(nil)

func New(cfg Config) *Provider {
	layers := slices.Clone(cfg.Layers)
	if cfg.Layers == nil {
		if cfg.Path == "" {
			cfg.Path = ".env"
		}
		layers = []string{cfg.Path}
	}
	return &Provider{layers: layers, override: cfg.Override}
}

func (*Provider) Name() string                       { return "env" }
func (*Provider) Available(ctx context.Context) bool { return ctx.Err() == nil }

func (p *Provider) Get(ctx context.Context, key string) (string, bool, error) {
	if !secrets.ValidKey(key) {
		return "", false, secrets.ErrInvalidName
	}
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if value, ok := os.LookupEnv(key); ok && !p.override {
		return value, true, nil
	}
	values, err := p.GetMany(ctx, []string{key})
	value, ok := values[key]
	return value, ok, err
}

func (p *Provider) GetMany(ctx context.Context, keys []string) (map[string]string, error) {
	for _, key := range keys {
		if !secrets.ValidKey(key) {
			return nil, secrets.ErrInvalidName
		}
	}
	if len(keys) == 0 {
		return map[string]string{}, ctx.Err()
	}
	file, err := p.read(ctx)
	if err != nil {
		return nil, err
	}
	values := secrets.Environment(keys)
	for _, key := range keys {
		_, present := values[key]
		if value, ok := file[key]; ok && (p.override || !present) {
			values[key] = value
		}
	}
	return values, nil
}

func (p *Provider) SyncToEnv(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return ctx.Err()
	}
	file, err := p.read(ctx)
	if err != nil {
		return err
	}
	if !p.override {
		for key := range secrets.Environment(keys) {
			delete(file, key)
		}
	}
	return secrets.WriteEnvironment(keys, file)
}

func (p *Provider) read(ctx context.Context) (map[string]string, error) {
	values := make(map[string]string)
	for _, layer := range p.layers {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		data, err := readLayer(layer)
		if err != nil {
			return nil, err
		}
		maps.Copy(values, data)
	}
	return values, ctx.Err()
}

func (p *Provider) Set(ctx context.Context, key, value string) error {
	return p.update(ctx, key, &value)
}

func (p *Provider) Delete(ctx context.Context, key string) error {
	return p.update(ctx, key, nil)
}

func (p *Provider) update(ctx context.Context, key string, value *string) error {
	if !secrets.ValidKey(key) {
		return secrets.ErrInvalidName
	}
	if value != nil && strings.ContainsRune(*value, 0) {
		return errors.New("env secrets: invalid value")
	}
	if len(p.layers) == 0 {
		return errors.New("env secrets: no writable layer")
	}
	writeMu.Lock()
	defer writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	path := p.layers[len(p.layers)-1]
	target, err := filepath.EvalSymlinks(path)
	if os.IsNotExist(err) {
		// Report a missing target for a dangling link without replacing the link itself.
		if _, check := os.Lstat(path); check == nil || !os.IsNotExist(check) {
			return errors.New("env secrets: writable layer is unavailable")
		}
		target, err = path, nil
	}
	if err != nil {
		return errors.New("env secrets: could not resolve writable layer")
	}
	if info, err := os.Stat(target); err == nil && info.Mode().Perm()&0200 == 0 {
		return errors.New("env secrets: writable layer is read-only")
	}
	current, err := readLayer(target)
	if err != nil {
		return err
	}
	if value == nil {
		delete(current, key)
	} else {
		current[key] = *value
	}
	if err := replaceLayer(ctx, target, encodeLayer(current)); err != nil {
		return err
	}
	if value == nil {
		return os.Unsetenv(key)
	}
	return secrets.WriteEnvironment([]string{key}, current)
}

func readLayer(path string) (map[string]string, error) {
	info, err := os.Stat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > fileLimit {
		return nil, errors.New("env secrets: unreadable or oversized layer")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, errors.New("env secrets: could not read layer")
	}
	defer file.Close()
	scanner := bufio.NewScanner(io.LimitReader(file, fileLimit+1))
	scanner.Buffer(make([]byte, 4096), fileLimit+1)
	values := make(map[string]string)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		key = strings.TrimSpace(key)
		if !ok || !secrets.ValidKey(key) {
			continue
		}
		values[key] = decodeValue(strings.TrimSpace(value))
	}
	if scanner.Err() != nil {
		return nil, errors.New("env secrets: could not read layer")
	}
	return values, nil
}

var decodeEscapes = strings.NewReplacer(`\n`, "\n", `\r`, "\r", `\t`, "\t", `\"`, `"`, `\\`, `\`)
var encodeEscapes = strings.NewReplacer(`\`, `\\`, "\n", `\n`, "\r", `\r`, "\t", `\t`, `"`, `\"`)

func decodeValue(value string) string {
	if len(value) < 2 || value[0] != value[len(value)-1] {
		return value
	}
	switch value[0] {
	case '"':
		return decodeEscapes.Replace(value[1 : len(value)-1])
	case '\'':
		return value[1 : len(value)-1]
	default:
		return value
	}
}

func encodeLayer(values map[string]string) string {
	var content strings.Builder
	for _, key := range slices.Sorted(maps.Keys(values)) {
		value := values[key]
		if strings.ContainsAny(value, `"'#\`) || strings.ContainsFunc(value, unicode.IsSpace) {
			value = `"` + encodeEscapes.Replace(value) + `"`
		}
		content.WriteString(key + "=" + value + "\n")
	}
	return content.String()
}

func replaceLayer(ctx context.Context, path, text string) error {
	if len(text) > fileLimit {
		return errors.New("env secrets: updated layer is too large")
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".molecule-env-*")
	if err != nil {
		return errors.New("env secrets: could not prepare private file")
	}
	defer os.Remove(file.Name())
	_, err = file.WriteString(text)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		return errors.New("env secrets: could not write private file")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return errors.New("env secrets: could not replace writable layer")
	}
	return nil
}
