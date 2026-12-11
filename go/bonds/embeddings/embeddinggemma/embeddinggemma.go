// Package embeddinggemma runs EmbeddingGemma with selective local ONNX encoders.
package embeddinggemma

import (
	"bytes"
	"context"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/internal/localembedding"
	_ "golang.org/x/image/bmp"
	_ "golang.org/x/image/webp"
)

const DefaultModel = "onnx-community/embeddinggemma-2-ONNX"
const prefix = "MOL_EMBEDDINGS_EMBEDDINGGEMMA_"

type InferenceInput = localembedding.Input
type Engine = localembedding.Engine

type Config struct {
	Model             string
	Dtype             string
	Device            string
	Modalities        []embeddings.Modality
	Dimensions        int
	Task              embeddings.Task
	ApplyPrefixes     *bool
	CacheDir          string
	LocalModelPath    string
	AllowRemoteModels *bool
	BatchSize         int
	RequestTimeout    time.Duration
	// NodeDir contains the application's pinned @huggingface/transformers installation.
	NodeDir string
	Engine  Engine
	// ResolveMedia converts a reference from app-controlled storage to bytes.
	ResolveMedia func(context.Context, embeddings.Media) ([]byte, error)
}

type Provider struct {
	model      string
	modalities []embeddings.Modality
	dimensions int
	task       embeddings.Task
	prefixes   bool
	batch      int
	timeout    time.Duration
	engine     Engine
	resolve    func(context.Context, embeddings.Media) ([]byte, error)
}

var _ embeddings.MultimodalProvider = (*Provider)(nil)

var tasks = map[embeddings.Task]string{
	embeddings.Search: "search result", embeddings.QuestionAnswering: "question answering", embeddings.FactChecking: "fact checking",
	embeddings.CodeRetrieval: "code retrieval", embeddings.Classification: "classification", embeddings.Clustering: "clustering", embeddings.Similarity: "sentence similarity",
}

func validDimensions(dimensions int) bool {
	sizes := MatryoshkaDimensions()
	return slices.Contains(sizes[:], dimensions)
}

// MatryoshkaDimensions returns the output sizes the model was trained for.
func MatryoshkaDimensions() [4]int { return [4]int{768, 512, 256, 128} }

// TruncateEmbedding returns the vector's prefix normalized to unit length.
// A vector already within the requested size is returned unchanged.
func TruncateEmbedding(vector []float64, dimensions int) []float64 {
	if len(vector) <= dimensions {
		return vector
	}
	end := dimensions
	if end < 0 {
		end = max(0, len(vector)+end)
	}
	short := slices.Clone(vector[:end])
	var length float64
	for _, value := range short {
		length = math.Hypot(length, value)
	}
	if length > 0 {
		for index := range short {
			short[index] /= length
		}
	}
	return short
}

// IsEmbeddingTask reports whether EmbeddingGemma supports the task's prefix.
func IsEmbeddingTask(task embeddings.Task) bool { return tasks[task] != "" }

func dimensionSetting(dimensions int) (int, error) {
	if dimensions == 0 {
		var err error
		dimensions, err = strconv.Atoi(localembedding.StringSetting("", prefix+"DIMENSIONS", "768"))
		if err != nil {
			return 0, localembedding.ErrInput
		}
	}
	if !validDimensions(dimensions) {
		return 0, localembedding.ErrInput
	}
	return dimensions, nil
}

func New(cfg Config) (*Provider, error) {
	model := localembedding.StringSetting(cfg.Model, prefix+"MODEL", DefaultModel)
	dtype := localembedding.StringSetting(cfg.Dtype, prefix+"DTYPE", "q8")
	device := localembedding.StringSetting(cfg.Device, prefix+"DEVICE", "cpu")
	task := embeddings.Task(localembedding.StringSetting(string(cfg.Task), prefix+"TASK", string(embeddings.Search)))
	dimensions, err := dimensionSetting(cfg.Dimensions)
	if err != nil || !localembedding.ValidModel(model) || !IsEmbeddingTask(task) || cfg.RequestTimeout < 0 ||
		!slices.Contains([]string{"fp32", "fp16", "q8", "q4", "q4f16"}, dtype) || !slices.Contains([]string{"cpu", "webgpu", "wasm"}, device) {
		return nil, localembedding.ErrInput
	}
	if cfg.RequestTimeout == 0 {
		cfg.RequestTimeout = 5 * time.Minute
	}
	modalities := []embeddings.Modality{embeddings.Text}
	if cfg.Modalities == nil {
		for name := range strings.SplitSeq(localembedding.StringSetting("", prefix+"MODALITIES", "text"), ",") {
			if name = strings.TrimSpace(name); name != "" {
				cfg.Modalities = append(cfg.Modalities, embeddings.Modality(name))
			}
		}
	}
	for _, mode := range cfg.Modalities {
		if mode != embeddings.Text && mode != embeddings.Image && mode != embeddings.Audio {
			return nil, localembedding.ErrInput
		}
		if !slices.Contains(modalities, mode) {
			modalities = append(modalities, mode)
		}
	}
	if cfg.Engine == nil {
		root := localembedding.StringSetting(cfg.LocalModelPath, prefix+"MODEL_PATH", "")
		cache := localembedding.StringSetting(cfg.CacheDir, prefix+"CACHE_DIR", "")
		remote := root == ""
		if cfg.AllowRemoteModels != nil {
			remote = *cfg.AllowRemoteModels
		}
		var modes []string
		for _, mode := range modalities {
			modes = append(modes, string(mode))
		}
		engine, err := localembedding.New(localembedding.Settings{Kind: "embeddinggemma", Model: model, Dtype: dtype, Device: device, Modalities: modes,
			ModelPath: root, CacheDir: cache, AllowRemote: remote, Threads: 1}, cfg.NodeDir, cfg.RequestTimeout)
		if err != nil {
			return nil, err
		}
		cfg.Engine = engine
	}
	return &Provider{model: model, modalities: modalities, dimensions: dimensions, task: task, prefixes: cfg.ApplyPrefixes == nil || *cfg.ApplyPrefixes,
		batch: min(128, localembedding.IntegerSetting(cfg.BatchSize, prefix+"BATCH_SIZE", 16)), timeout: cfg.RequestTimeout,
		engine: cfg.Engine, resolve: cfg.ResolveMedia}, nil
}

func (*Provider) Name() string { return "embeddinggemma" }

func (p *Provider) Modalities() []embeddings.Modality { return slices.Clone(p.modalities) }

func (p *Provider) Close() error { return p.engine.Close() }

// EmbedQuery embeds a search query with the task configured for this provider.
func (p *Provider) EmbedQuery(ctx context.Context, text string) ([]float64, error) {
	return embeddings.EmbedQuery(ctx, p, text, embeddings.Options{})
}

// EmbedDocuments embeds documents for indexing, preserving their input order.
func (p *Provider) EmbedDocuments(ctx context.Context, texts []string) ([][]float64, error) {
	return embeddings.EmbedDocuments(ctx, p, texts, embeddings.Options{})
}

func (p *Provider) Embed(ctx context.Context, texts []string, options embeddings.Options) (embeddings.Result, error) {
	if len(texts) == 0 {
		return embeddings.Result{Model: p.model, Vectors: [][]float64{}}, nil
	}
	options, err := p.options(options)
	if err != nil {
		return embeddings.Result{}, err
	}
	inputs := make([]InferenceInput, len(texts))
	for index, text := range texts {
		if !localembedding.ValidText(text) {
			return embeddings.Result{}, localembedding.ErrInput
		}
		inputs[index] = localembedding.TextInput(p.prompt(text, options))
	}
	return p.embed(ctx, inputs, p.batch, options.Dimensions)
}

func (p *Provider) EmbedContent(ctx context.Context, content []embeddings.Content, options embeddings.Options) (embeddings.Result, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	options, err := p.options(options)
	if err != nil {
		return embeddings.Result{}, err
	}
	inputs := make([]InferenceInput, len(content))
	for index, item := range content {
		if err := ctx.Err(); err != nil {
			return embeddings.Result{}, err
		}
		hasText := item.Text != "" || item.TextPresent
		if item.Video != nil || !localembedding.ValidText(item.Text) || !hasText && item.Audio == nil && item.Image == nil {
			return embeddings.Result{}, localembedding.ErrInput
		}
		if hasText {
			text := item.Text
			if item.Image != nil && !strings.Contains(text, "<|image|>") {
				text += " <|image|>"
			}
			if item.Audio != nil && !strings.Contains(text, "<|audio|>") {
				text += " <|audio|>"
			}
			inputs[index] = localembedding.TextInput(p.prompt(text, options))
		}
		inputs[index].Image, err = p.media(ctx, item.Image, embeddings.Image)
		if err != nil {
			return embeddings.Result{}, err
		}
		inputs[index].Audio, err = p.media(ctx, item.Audio, embeddings.Audio)
		if err != nil {
			return embeddings.Result{}, err
		}
	}
	return p.embed(ctx, inputs, 1, options.Dimensions)
}

func (p *Provider) embed(ctx context.Context, input []InferenceInput, batch, dimensions int) (embeddings.Result, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	vectors, err := localembedding.Batches(ctx, p.engine, input, batch, 768)
	if err != nil {
		return embeddings.Result{}, err
	}
	for index, vector := range vectors {
		vectors[index] = TruncateEmbedding(vector, dimensions)
	}
	return embeddings.Result{Model: p.model, Vectors: vectors}, nil
}

func (p *Provider) options(input embeddings.Options) (embeddings.Options, error) {
	if input.Task == "" {
		input.Task = p.task
	}
	if input.Dimensions == 0 {
		input.Dimensions = p.dimensions
	}
	if input.InputType == "" {
		input.InputType = embeddings.DocumentInput
	}
	if !IsEmbeddingTask(input.Task) || !validDimensions(input.Dimensions) || input.InputType != embeddings.DocumentInput && input.InputType != embeddings.QueryInput {
		return embeddings.Options{}, localembedding.ErrInput
	}
	return input, nil
}

func (p *Provider) prompt(text string, options embeddings.Options) string {
	if !p.prefixes {
		return text
	}
	return ApplyTaskPrefix(text, options.Task, options.InputType)
}

// ApplyTaskPrefix prepares text for a supported task, preserving existing prefixes.
func ApplyTaskPrefix(text string, task embeddings.Task, inputType embeddings.InputType) string {
	if strings.HasPrefix(text, "task: ") || strings.HasPrefix(text, "title: ") {
		return text
	}
	if inputType == embeddings.QueryInput || task == embeddings.Classification || task == embeddings.Clustering || task == embeddings.Similarity {
		return "task: " + tasks[task] + " | query: " + text
	}
	return "title: none | text: " + text
}

func (p *Provider) media(ctx context.Context, media *embeddings.Media, kind embeddings.Modality) ([]byte, error) {
	if media == nil {
		return nil, nil
	}
	if !slices.Contains(p.modalities, kind) {
		return nil, localembedding.ErrInput
	}
	data := media.Bytes
	if media.URI != "" {
		if len(data) != 0 || len(media.URI) > 4096 || p.resolve == nil {
			return nil, localembedding.ErrInput
		}
		var err error
		data, err = p.resolve(ctx, *media)
		if err != nil {
			return nil, err
		}
	}
	if len(data) == 0 || len(data) > 8<<20 {
		return nil, localembedding.ErrInput
	}
	mime := strings.ToLower(media.MIMEType)
	if kind == embeddings.Audio {
		if len(data) < 12 || string(data[:4]) != "RIFF" || string(data[8:12]) != "WAVE" ||
			!slices.Contains([]string{"", "audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave"}, mime) {
			return nil, localembedding.ErrInput
		}
		return data, nil
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width < 1 || config.Height < 1 || config.Width > 8192 || config.Height > 8192 || config.Width*config.Height > 16<<20 ||
		mime != "" && mime != "image/"+format {
		return nil, localembedding.ErrInput
	}
	return data, nil
}
