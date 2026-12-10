package local

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
)

func TestPublishedLocalEmbeddingsOffline(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_LOCAL_EMBEDDINGS_NODE_DIR")
	modelRoot := os.Getenv("MOLECULE_TEST_LOCAL_EMBEDDINGS_MODEL_PATH")
	if fixture == "" || modelRoot == "" {
		t.Skip("requires the pinned TypeScript embeddings provider and offline BGE model")
	}
	if !filepath.IsAbs(fixture) || !filepath.IsAbs(modelRoot) {
		t.Fatal("use absolute paths for the published embeddings provider and model root")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedLocalEmbeddingsProgram, modelRoot)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "NODE_NO_WARNINGS=1"}
	output, err := command.Output()
	var reference map[string]struct {
		Batch, Empty embeddings.Result
		Query        []float64
		Documents    [][]float64
	}
	if err != nil || json.Unmarshal(output, &reference) != nil || len(reference) != 2 {
		t.Fatal("the published TypeScript provider could not compute the offline reference vectors")
	}
	inputs := []string{"A striped cat rests on a chair.", "The stars rise above the horizon.", "Écoutez la pluie."}
	for _, pooling := range []string{"cls", "mean"} {
		t.Run(pooling, func(t *testing.T) {
			normalize, remote := pooling == "cls", false
			provider, err := New(Config{Model: DefaultModel, Pooling: pooling, Normalize: &normalize, AllowRemoteModels: &remote,
				LocalModelPath: modelRoot, NodeDir: fixture, BatchSize: 2, InferenceThreads: 1, RequestTimeout: 30 * time.Second})
			if err != nil {
				t.Fatal("could not configure Go BGE inference")
			}
			t.Cleanup(func() { _ = provider.Close() })
			model := reference[pooling]
			batch, err := provider.Embed(ctx, inputs, embeddings.Options{Model: "go-ignored-per-request-model"})
			if err != nil || batch.Model != model.Batch.Model || batch.Model != DefaultModel || batch.Usage != model.Batch.Usage {
				t.Fatal("Go changed the configured model or local-inference usage contract")
			}
			matchPublishedVectors(t, batch.Vectors, model.Batch.Vectors)
			empty, err := provider.Embed(ctx, nil, embeddings.Options{})
			if err != nil || empty.Model != model.Empty.Model || empty.Usage != model.Empty.Usage || empty.Vectors == nil || len(empty.Vectors) != 0 {
				t.Fatal("Go changed the empty embeddings response")
			}
			query, err := embeddings.EmbedQuery(ctx, provider, inputs[0], embeddings.Options{})
			if err != nil {
				t.Fatal("Go could not infer the standalone query")
			}
			matchPublishedVectors(t, [][]float64{query}, [][]float64{model.Query})
			documents, err := embeddings.EmbedDocuments(ctx, provider, inputs, embeddings.Options{})
			if err != nil {
				t.Fatal("Go could not infer the document batch")
			}
			matchPublishedVectors(t, documents, model.Documents)
			if err := provider.Close(); err != nil {
				t.Fatal("could not shut down the local inference worker")
			}
			if _, err := embeddings.EmbedQuery(ctx, provider, inputs[0], embeddings.Options{}); err == nil {
				t.Fatal("Go restarted a closed local inference worker")
			}
		})
	}
	t.Run("unpooled", func(t *testing.T) {
		provider, err := New(Config{Model: DefaultModel, Pooling: "none", LocalModelPath: modelRoot, NodeDir: fixture})
		if err != nil {
			t.Fatal("could not configure the unpooled BGE model")
		}
		defer provider.Close()
		if _, err := provider.Embed(ctx, inputs, embeddings.Options{}); err == nil {
			t.Fatal("Go accepted token tensors where the published contract requires vectors")
		}
	})
}

func matchPublishedVectors(t *testing.T, got, want [][]float64) {
	t.Helper()
	if len(got) == 0 || len(got) != len(want) {
		t.Fatal("Go changed the vector count")
	}
	for row := range want {
		if len(got[row]) != 384 || len(want[row]) != 384 {
			t.Fatal("Go changed the BGE output width")
		}
		for column, value := range want[row] {
			if actual := got[row][column]; math.IsNaN(actual) || math.Abs(actual-value) > 1e-6 {
				t.Fatalf("Go differed from the published BGE output at row %d, column %d", row, column)
			}
		}
	}
}

const publishedLocalEmbeddingsProgram = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-embeddings-local';
const inputs=['A striped cat rests on a chair.','The stars rise above the horizon.','Écoutez la pluie.'];
const result={};
for (const pooling of ['cls','mean']) {
  const provider=createProvider({model:'Xenova/bge-small-en-v1.5',pooling,normalize:pooling==='cls',
    allowRemoteModels:false,localModelPath:process.argv[1],batchSize:2,inferenceThreads:1,requestTimeoutMs:30000});
  try {
    result[pooling]={batch:await provider.embed({input:inputs,model:'go-ignored-per-request-model'}),
      empty:await provider.embed({input:[]}),query:await provider.embedQuery(inputs[0]),documents:await provider.embedDocuments(inputs)};
  } finally {
    await provider.close();
  }
  await assert.rejects(provider.embedQuery(inputs[0]));
}
const unpooled=createProvider({model:'Xenova/bge-small-en-v1.5',pooling:'none',allowRemoteModels:false,localModelPath:process.argv[1]});
try {
  await assert.rejects(unpooled.embed({input:inputs}));
} finally {
  await unpooled.close();
}
process.stdout.write(JSON.stringify(result));
`
