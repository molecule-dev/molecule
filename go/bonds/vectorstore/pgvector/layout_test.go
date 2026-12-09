package pgvector

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPGVectorTypeScriptLayoutLive(t *testing.T) {
	ctx := t.Context()
	address := dbtest.PostgreSQLURL(t)
	sql, err := pgx.Connect(ctx, address)
	if err != nil {
		t.Fatal("could not connect to the isolated vector fixture")
	}
	defer sql.Close(ctx)
	for _, statement := range []string{
		`CREATE EXTENSION IF NOT EXISTS vector`,
		`CREATE TABLE "mol_vectors_collections" (name TEXT PRIMARY KEY, dimension INTEGER NOT NULL, metric TEXT NOT NULL DEFAULT 'cosine', created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
		`CREATE TABLE "mol_vectors_go_legacy__" (id TEXT PRIMARY KEY, embedding vector(2) NOT NULL, metadata JSONB,
			content TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
		`CREATE TABLE "mol_vectors_go_collections" (id TEXT PRIMARY KEY, embedding vector(2) NOT NULL)`,
		`INSERT INTO "mol_vectors_collections" (name, dimension) VALUES ('go-legacy"-', 2), ('go_collections', 2)`,
		`INSERT INTO "mol_vectors_go_legacy__" (id, embedding, metadata, content) VALUES ('go-transfer', '[1,0]', '{"owner":"go-fixture"}', 'go-from-typescript')`,
	} {
		if _, err := sql.Exec(ctx, statement); err != nil {
			t.Fatalf("could not seed the TypeScript table layout: %v", err)
		}
	}
	provider, err := Open(ctx, Config{URL: address})
	if err != nil {
		t.Fatal("could not open the legacy-compatible native connection")
	}
	defer provider.Close()
	const legacy = `go-legacy"-`
	names, err := provider.Collections(ctx)
	if err != nil || len(names) != 2 || !slices.Contains(names, legacy) || !slices.Contains(names, "go_collections") {
		t.Fatalf("existing TypeScript collections were not discovered: %v", err)
	}
	found, err := provider.Query(ctx, vectorstore.Query{Collection: legacy, Embedding: []float64{1, 0}, TopK: 1,
		Filters: []vectorstore.Filter{{Field: "owner", Operator: "eq", Value: "go-fixture"}}})
	if err != nil || len(found) != 1 || found[0].Score != 1 || found[0].Record.Content == nil || *found[0].Record.Content != "go-from-typescript" {
		t.Fatalf("Go could not query the existing TypeScript vector and metadata: %v", err)
	}
	updated := "go-from-native"
	if err := provider.Upsert(ctx, legacy, []vectorstore.Record{{ID: "go-transfer", Embedding: []float64{0, 1}, Content: &updated}}); err != nil {
		t.Fatal(err)
	}
	var content string
	if err := sql.QueryRow(ctx, `SELECT content FROM "mol_vectors_go_legacy__" WHERE id='go-transfer'`).Scan(&content); err != nil || content != updated {
		t.Fatalf("native write was not visible in the TypeScript table: %v", err)
	}
	if err := provider.Create(ctx, vectorstore.Collection{Name: "go_legacy__", Dimension: 2}); err == nil {
		t.Fatal("a colliding TypeScript table name was allowed to take over an existing vector collection")
	}
	if err := provider.Create(ctx, vectorstore.Collection{Name: "go-new-ts", Dimension: 2}); err != nil {
		t.Fatal(err)
	}
	if _, err := sql.Exec(ctx, `INSERT INTO "mol_vectors_go_new_ts" (id,embedding) VALUES ('go-from-ts', '[1,1]')`); err != nil {
		t.Fatal("TypeScript layout could not write a Go-created collection")
	}
	if rows, err := provider.Fetch(ctx, "go-new-ts", []string{"go-from-ts"}); err != nil || len(rows) != 1 || !slices.Equal(rows[0].Embedding, []float64{1, 1}) {
		t.Fatalf("native runtime could not read a subsequent TypeScript-compatible write: %v", err)
	}
	if err := provider.DeleteCollection(ctx, "go-new-ts"); err != nil {
		t.Fatal(err)
	}
	var removed bool
	if err := sql.QueryRow(ctx, `SELECT to_regclass('mol_vectors_go_new_ts') IS NULL`).Scan(&removed); err != nil || !removed {
		t.Fatal("deleting a collection orphaned its TypeScript-layout table")
	}
	config := Config{URL: "postgresql://go-user:go-sensitive-credential@localhost/go-isolated"}
	serialized, err := json.Marshal(config)
	if err != nil || strings.Contains(string(serialized), "go-sensitive") || strings.Contains(fmt.Sprintf("%v %#v %#v", config, config, provider), "go-sensitive") {
		t.Fatal("PostgreSQL vector configuration formatting exposed credentials")
	}
	if _, err := sql.Exec(ctx, `CREATE SCHEMA "go_vector_layouts"`); err != nil {
		t.Fatal(err)
	}
	native, err := Open(ctx, Config{URL: address, Schema: "go_vector_layouts"})
	if err != nil {
		t.Fatal("could not initialize the native namespace")
	}
	defer native.Close()
	if err := native.Create(ctx, vectorstore.Collection{Name: "go-native", Dimension: 2}); err != nil {
		t.Fatal(err)
	}
	shared, err := Open(ctx, Config{URL: address, Schema: "go_vector_layouts", TypeScriptLayout: true})
	if err != nil {
		t.Fatal("could not explicitly select the TypeScript namespace")
	}
	defer shared.Close()
	if err := shared.Create(ctx, vectorstore.Collection{Name: "go-shared", Dimension: 2}); err != nil {
		t.Fatal(err)
	}
	if _, err := sql.Exec(ctx, `INSERT INTO "go_vector_layouts"."mol_vectors_collections" (name, dimension) VALUES ('go-legacy-defaults', 2)`); err != nil {
		t.Fatal("registry written by Go did not supply TypeScript-compatible defaults")
	}
	reader, err := Open(ctx, Config{URL: address, Schema: "go_vector_layouts"})
	if err != nil {
		t.Fatal("could not reopen the original Go namespace")
	}
	defer reader.Close()
	if names, err := reader.Collections(ctx); err != nil || !slices.Equal(names, []string{"go-native"}) {
		t.Fatal("adding the TypeScript namespace displaced an existing native catalog")
	}
}
