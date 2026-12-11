// Package local embeds text with a cached offline-capable feature extraction model.
package local

import (
	"context"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/internal/localembedding"
)

const DefaultModel = "Xenova/bge-small-en-v1.5"

type InferenceInput = localembedding.Input
type Engine = localembedding.Engine

type Config struct {
	Model             string
	Pooling           string
	Normalize         *bool
	CacheDir          string
	LocalModelPath    string
	AllowRemoteModels *bool
	BatchSize         int
	InferenceThreads  int
	RequestTimeout    time.Duration
	// NodeDir contains the application's pinned @huggingface/transformers installation.
	NodeDir string
	Engine  Engine
}

type Provider struct {
	model   string
	batch   int
	timeout time.Duration
	engine  Engine
}

var _ embeddings.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	model := localembedding.StringSetting(cfg.Model, "MOL_EMBEDDINGS_LOCAL_MODEL", DefaultModel)
	if cfg.Pooling == "" {
		cfg.Pooling = "cls"
	}
	if !localembedding.ValidModel(model) || !slices.Contains([]string{"cls", "mean", "none"}, cfg.Pooling) || cfg.RequestTimeout < 0 {
		return nil, localembedding.ErrInput
	}
	batch := min(128, localembedding.IntegerSetting(cfg.BatchSize, "MOL_EMBEDDINGS_LOCAL_BATCH_SIZE", 32))
	threads := min(32, localembedding.IntegerSetting(cfg.InferenceThreads, "MOL_EMBEDDINGS_LOCAL_THREADS", 1))
	if cfg.RequestTimeout == 0 {
		millis := min(2147483647, localembedding.IntegerSetting(0, "MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS", 300000))
		cfg.RequestTimeout = time.Duration(millis) * time.Millisecond
	}
	if cfg.Engine == nil {
		root := localembedding.StringSetting(cfg.LocalModelPath, "MOL_EMBEDDINGS_LOCAL_MODEL_PATH", "")
		cache := localembedding.StringSetting(cfg.CacheDir, "MOL_EMBEDDINGS_LOCAL_CACHE_DIR", "")
		remote := root == ""
		if cfg.AllowRemoteModels != nil {
			remote = *cfg.AllowRemoteModels
		}
		engine, err := localembedding.New(localembedding.Settings{Kind: "local", Model: model, Pooling: cfg.Pooling,
			Normalize: cfg.Normalize == nil || *cfg.Normalize, ModelPath: root, CacheDir: cache, AllowRemote: remote, Threads: threads}, cfg.NodeDir, cfg.RequestTimeout)
		if err != nil {
			return nil, err
		}
		cfg.Engine = engine
	}
	return &Provider{model: model, batch: batch, engine: cfg.Engine, timeout: cfg.RequestTimeout}, nil
}

func (*Provider) Name() string { return "local" }

func (p *Provider) Close() error { return p.engine.Close() }

func (p *Provider) Embed(ctx context.Context, text []string, _ embeddings.Options) (embeddings.Result, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	inputs := make([]InferenceInput, len(text))
	for i, item := range text {
		if !localembedding.ValidText(item) {
			return embeddings.Result{}, localembedding.ErrInput
		}
		inputs[i] = localembedding.TextInput(item)
	}
	vectors, err := localembedding.Batches(ctx, p.engine, inputs, p.batch, 0)
	if err != nil {
		return embeddings.Result{}, err
	}
	return embeddings.Result{Model: p.model, Vectors: vectors}, nil
}
