package localembedding

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestNodeWorkerReuseAndCancellation(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node.js is not installed")
	}
	root := t.TempDir()
	module := filepath.Join(root, "node_modules", "@huggingface", "transformers")
	if err := os.MkdirAll(module, 0700); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"package.json": `{"name":"@huggingface/transformers","type":"module","exports":"./index.mjs"}`,
		"index.mjs": `export const env = {};
export async function pipeline(_kind, model, config) {
  if (model !== 'go-test-model' || config.session_options.intraOpNumThreads !== 2 || env.allowRemoteModels) throw new Error('invalid fixture config');
  let count = 0;
  return async function infer(texts, options) {
    if (options.pooling !== 'cls' || !options.normalize) throw new Error('invalid fixture options');
    if (texts[0] === 'block') await new Promise(resolve => setTimeout(resolve, 10000));
    return {tolist() { return texts.map(text => [++count, text.length]) }};
  };
}`,
	} {
		if err := os.WriteFile(filepath.Join(module, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	worker, err := New(Settings{Kind: "local", Model: "go-test-model", Pooling: "cls", Normalize: true, Threads: 2}, root, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = worker.Close() })
	for count := 1; count < 3; count++ {
		vectors, err := worker.Infer(t.Context(), []Input{TextInput("go-test")})
		if err != nil || len(vectors) != 1 || len(vectors[0]) != 2 || vectors[0][0] != float64(count) || vectors[0][1] != 7 {
			t.Fatalf("resident model invocation %d failed: %v", count, err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := worker.Infer(ctx, []Input{TextInput("block")}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("canceled inference: %v", err)
	}
	vectors, err := worker.Infer(t.Context(), []Input{TextInput("go-restart")})
	if err != nil || len(vectors) != 1 || len(vectors[0]) != 2 || vectors[0][0] != 1 {
		t.Fatalf("worker did not recover: %v", err)
	}
	if err := worker.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := worker.Infer(t.Context(), []Input{TextInput("closed")}); !errors.Is(err, context.Canceled) {
		t.Fatalf("closed worker accepted inference: %v", err)
	}
}
