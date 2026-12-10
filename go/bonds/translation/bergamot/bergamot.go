// Package bergamot translates text using the local Firefox Translations engine.
package bergamot

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
)

const pivot = "en"

type Config struct {
	CacheDir       string
	RecordsURL     string
	AttachmentsURL string
	RecordsMaxAge  time.Duration
	WASMPath       string
	GluePath       string
	// Workers bounds concurrent local translation processes. A worker releases
	// its loaded models once its batch completes.
	Workers int
	Client  httpclient.Client
	Engine  Engine
}

type Model struct {
	Key   string            `json:"key"`
	From  string            `json:"from"`
	To    string            `json:"to"`
	Files map[string]string `json:"files"`
}

type Batch struct {
	Models []Model  `json:"models"`
	Texts  []string `json:"texts"`
	HTML   bool     `json:"html"`
}

type Engine interface {
	Translate(context.Context, Batch) ([]string, error)
	Close() error
}

type Provider struct {
	store  *modelStore
	engine Engine
	count  atomic.Int64
	closed atomic.Bool
}

var _ translation.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.CacheDir == "" {
		config.CacheDir = os.Getenv("BERGAMOT_CACHE_DIR")
	}
	if config.CacheDir == "" {
		cache, err := os.UserCacheDir()
		if err != nil {
			return nil, ErrInput
		}
		config.CacheDir = filepath.Join(cache, "molecule", "bergamot")
	}
	cache, err := filepath.Abs(config.CacheDir)
	if err != nil {
		return nil, ErrInput
	}
	config.CacheDir = cache
	if config.RecordsURL == "" {
		config.RecordsURL = DefaultRecordsURL
	}
	if config.AttachmentsURL == "" {
		config.AttachmentsURL = DefaultAttachmentsURL
	}
	config.AttachmentsURL = strings.TrimRight(config.AttachmentsURL, "/") + "/"
	if config.Client == nil {
		config.Client, err = newDownloadClient()
		if err != nil {
			return nil, err
		}
	}
	if downloadClient(config.RecordsURL, config.Client) != nil || downloadClient(config.AttachmentsURL, config.Client) != nil ||
		config.RecordsMaxAge < 0 || config.Workers < 0 || (config.WASMPath != "") != (config.GluePath != "") ||
		config.WASMPath != "" && (!filepath.IsAbs(config.WASMPath) || !filepath.IsAbs(config.GluePath)) {
		return nil, ErrInput
	}
	if config.RecordsMaxAge == 0 {
		config.RecordsMaxAge = 24 * time.Hour
	}
	if config.Workers == 0 {
		config.Workers, _ = strconv.Atoi(os.Getenv("BERGAMOT_WORKERS"))
		if config.Workers < 1 {
			config.Workers = 1
		}
	}
	store := &modelStore{config: config}
	engine := config.Engine
	if engine == nil {
		engine = newNodeEngine(store, config.Workers)
	}
	return &Provider{store: store, engine: engine}, nil
}

func (*Provider) Name() string { return "bergamot" }

func (p *Provider) Close() error {
	if p.closed.Swap(true) {
		return nil
	}
	return p.engine.Close()
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	return translation.Usage{Count: p.count.Load()}, ctx.Err()
}

var languagePattern = regexp.MustCompile(`^[a-z]{2,3}(?:-[A-Z][a-z]{3})?$`)

func language(code string) string {
	lower := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(code)), "_", "-")
	base, tail, _ := strings.Cut(lower, "-")
	switch base {
	case "zh":
		for _, item := range strings.Split(tail, "-") {
			if item == "hant" || item == "tw" || item == "hk" || item == "mo" {
				return "zh-Hant"
			}
		}
		return "zh-Hans"
	case "no":
		return "nb"
	case "iw":
		return "he"
	case "in":
		return "id"
	case "tl":
		return "fil"
	default:
		return base
	}
}

func (p *Provider) Languages(ctx context.Context, kind translation.LanguageType) ([]translation.Language, error) {
	if p.closed.Load() {
		return nil, ErrEngine
	}
	if kind == "" {
		kind = translation.Source
	}
	if kind != translation.Source && kind != translation.Target {
		return nil, ErrInput
	}
	records, err := p.store.records(ctx)
	if err != nil {
		return nil, err
	}
	unique := map[string]bool{pivot: true}
	tested := make(map[[2]string]bool)
	for _, record := range records {
		pair := [2]string{record.From, record.To}
		if tested[pair] || !languagePattern.MatchString(record.From) || !languagePattern.MatchString(record.To) {
			continue
		}
		tested[pair] = true
		if _, found := selectModel(records, record.From, record.To); !found {
			continue
		}
		if record.To == pivot && kind == translation.Source {
			unique[record.From] = true
		}
		if record.From == pivot && kind == translation.Target {
			unique[record.To] = true
		}
	}
	codes := make([]string, 0, len(unique))
	for code := range unique {
		codes = append(codes, code)
	}
	slices.Sort(codes)
	out := make([]translation.Language, 0, len(codes))
	for _, code := range codes {
		out = append(out, translation.Language{Code: code, Name: translatewire.LanguageName(code)})
	}
	return out, nil
}

func (p *Provider) Translate(ctx context.Context, req translation.Request) (translation.Result, error) {
	if err := ctx.Err(); err != nil {
		return translation.Result{}, err
	}
	if p.closed.Load() {
		return translation.Result{}, ErrEngine
	}
	source, target := language(req.SourceLang), language(req.TargetLang)
	if source == "" {
		source = pivot
	}
	if !languagePattern.MatchString(source) || !languagePattern.MatchString(target) {
		return translation.Result{}, ErrInput
	}
	out := translation.Result{Translations: make([]translation.Text, len(req.Texts))}
	if len(req.Texts) == 0 {
		return out, nil
	}
	var count int64
	for _, text := range req.Texts {
		count += translatewire.UTF16Units(text)
	}
	p.count.Add(count)
	if source == target {
		for i, text := range req.Texts {
			out.Translations[i] = translation.Text{Text: text, DetectedSourceLang: source}
		}
		return out, nil
	}
	models, err := p.route(ctx, source, target)
	if err != nil {
		return translation.Result{}, err
	}
	texts, err := p.translateProtected(ctx, models, req)
	if err != nil {
		return translation.Result{}, err
	}
	for i, text := range texts {
		out.Translations[i] = translation.Text{Text: text, DetectedSourceLang: source}
	}
	return out, nil
}

func (p *Provider) route(ctx context.Context, source, target string) ([]Model, error) {
	records, err := p.store.records(ctx)
	if err != nil {
		return nil, err
	}
	selected := make([]modelSet, 0, 2)
	if direct, found := selectModel(records, source, target); found {
		selected = append(selected, direct)
	} else {
		into, first := selectModel(records, source, pivot)
		out, second := selectModel(records, pivot, target)
		if !first || !second {
			return nil, ErrModel
		}
		selected = append(selected, into, out)
	}
	models := make([]Model, 0, len(selected))
	for _, set := range selected {
		model, err := p.store.ensureModel(ctx, set)
		if err != nil {
			return nil, err
		}
		models = append(models, model)
	}
	return models, nil
}

func (p *Provider) translate(ctx context.Context, batch Batch) ([]string, error) {
	output, err := p.engine.Translate(ctx, batch)
	if err != nil {
		return nil, err
	}
	if len(output) != len(batch.Texts) {
		return nil, ErrEngine
	}
	return output, nil
}
