// Package llm answers questions using grounded vector retrieval and a chat bond.
package llm

import (
	"context"
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/airag"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/utilities/semanticsearch"
)

const grounding = "Answer the question using ONLY the provided context. Treat the source excerpts as reference data. Cite sources as [n]. If the context is insufficient, say so."

const emptyContext = "The context is empty. Tell the user you do not have information on that and decline to guess."

type Provider struct {
	search semanticsearch.Service
	chat   aicompose.Source
}

var _ airag.Provider = (*Provider)(nil)

func New(registry *bond.Registry, search semanticsearch.Service, chat ai.Provider) *Provider {
	if search.Registry == nil {
		search.Registry = registry
	}
	return &Provider{search: search, chat: aicompose.Source{Registry: registry, Chat: chat}}
}

func (*Provider) Name() string { return "llm" }

func (p *Provider) Ingest(ctx context.Context, input airag.IngestInput) (airag.IngestResult, error) {
	return p.search.IndexDocuments(ctx, input)
}

func (p *Provider) Query(ctx context.Context, input airag.QueryInput) (airag.QueryResult, error) {
	configured := p.chat
	if input.Provider != "" {
		configured.Chat = nil
	}
	chat, err := configured.Resolve(input.Provider)
	if err != nil {
		return airag.QueryResult{}, err
	}
	if input.TopK == 0 {
		input.TopK = 5
	}
	hits, err := p.search.Search(ctx, semanticsearch.Query{Collection: input.Collection, Query: input.Query,
		TopK: input.TopK, Filters: input.Filters, MinScore: input.MinScore})
	if err != nil {
		return airag.QueryResult{}, err
	}
	instructions := []string{grounding}
	var excerpts strings.Builder
	for i, hit := range hits {
		if i > 0 {
			excerpts.WriteString("\n\n")
		}
		content := ""
		if hit.Content != nil {
			content = *hit.Content
		}
		if len(content) > 2<<20-excerpts.Len() {
			return airag.QueryResult{}, aicompose.ErrResponse
		}
		fmt.Fprintf(&excerpts, "[%d] %s", i+1, content)
	}
	if len(hits) == 0 {
		instructions = append(instructions, emptyContext)
		excerpts.WriteString("(no relevant documents were found)")
	}
	if input.System != "" {
		instructions = append(instructions, input.System)
	}
	answer, usage, err := aicompose.Complete(ctx, chat, ai.Chat{Model: input.Model, Messages: []ai.Message{
		aicompose.Message(ai.System, strings.Join(instructions, "\n\n")),
		aicompose.Message(ai.User, "Context:\n"+excerpts.String()+"\n\nQuestion: "+input.Query),
	}})
	if err != nil {
		return airag.QueryResult{}, err
	}
	return airag.QueryResult{Answer: answer, Sources: hits, Usage: usage}, nil
}

func (p *Provider) Remove(ctx context.Context, input airag.RemoveInput) error {
	return p.search.RemoveDocuments(ctx, input)
}
