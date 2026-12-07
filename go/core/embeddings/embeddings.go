// Package embeddings defines provider-neutral text and multimodal embeddings.
package embeddings

import "context"

const Category = "ai-embeddings"

type Task string

const (
	Search            Task = "search"
	QuestionAnswering Task = "question-answering"
	FactChecking      Task = "fact-checking"
	CodeRetrieval     Task = "code-retrieval"
	Classification    Task = "classification"
	Clustering        Task = "clustering"
	Similarity        Task = "similarity"
)

type InputType string

const (
	QueryInput    InputType = "query"
	DocumentInput InputType = "document"
)

type Modality string

const (
	Text  Modality = "text"
	Image Modality = "image"
	Audio Modality = "audio"
	Video Modality = "video"
)

// Options select a model, its output dimensions, and instruction context.
type Options struct {
	Model      string
	Dimensions int
	Task       Task
	InputType  InputType
}

// Usage reports tokens from the upstream provider when its API supplies them.
type Usage struct {
	PromptTokens int `json:"promptTokens"`
	TotalTokens  int `json:"totalTokens"`
}

// Result contains one vector per input, in input order.
type Result struct {
	Vectors [][]float64 `json:"embeddings"`
	Model   string      `json:"model"`
	Usage   Usage       `json:"usage"`
}

// Media contains bytes or a remote file URI and its MIME type.
type Media struct {
	Bytes    []byte
	URI      string
	MIMEType string
}

// Content is a single embedding input that can combine media with text.
type Content struct {
	Text                string
	Image, Audio, Video *Media
}

// Provider generates text vectors. Pass QueryInput or DocumentInput for
// models that distinguish search queries from documents.
type Provider interface {
	Name() string
	Embed(context.Context, []string, Options) (Result, error)
}

// MultimodalProvider advertises the content kinds it accepts.
type MultimodalProvider interface {
	Provider
	Modalities() []Modality
	EmbedContent(context.Context, []Content, Options) (Result, error)
}
