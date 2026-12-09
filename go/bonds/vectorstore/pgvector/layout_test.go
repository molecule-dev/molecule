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

func TestPGVectorTypeScriptFilterSemanticsLive(t *testing.T) {
	ctx := t.Context()
	store, err := Open(ctx, Config{URL: dbtest.PostgreSQLURL(t), TypeScriptLayout: true})
	if err != nil {
		t.Fatal("could not open the shared vector namespace")
	}
	defer store.Close()
	const name = "go-filter-layout"
	if err := store.Create(ctx, vectorstore.Collection{Name: name, Dimension: 2}); err != nil {
		t.Fatal(err)
	}
	records := []vectorstore.Record{
		{ID: "go-typed", Embedding: []float64{1, 0}, Metadata: map[string]any{
			"tier_level": true, "tier.level": false, "amount": 10,
		}},
		{ID: "go-text", Embedding: []float64{0, 1}, Metadata: map[string]any{
			"tier_level": "true", "amount": " 1.5e1 ",
		}},
		{ID: "go-other", Embedding: []float64{-1, 0}, Metadata: map[string]any{
			"tier_level": "go-other", "amount": "unrated",
		}},
		{ID: "go-no-metadata", Embedding: []float64{-1, 0}},
	}
	if err := store.Upsert(ctx, name, records); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name   string
		filter vectorstore.Filter
		want   []string
	}{
		{"equal", vectorstore.Filter{Field: "tier.level", Operator: "eq", Value: true}, []string{"go-typed", "go-text"}},
		{"different", vectorstore.Filter{Field: "tier.level", Operator: "ne", Value: true}, []string{"go-other"}},
		{"in", vectorstore.Filter{Field: "tier.level", Operator: "in", Value: []any{"true", "go-other"}}, []string{"go-typed", "go-text", "go-other"}},
		{"empty", vectorstore.Filter{Field: "tier.level", Operator: "in", Value: []string{}}, nil},
		{"greater", vectorstore.Filter{Field: "amount", Operator: "gt", Value: 10}, []string{"go-text"}},
		{"at-least", vectorstore.Filter{Field: "amount", Operator: "gte", Value: 10}, []string{"go-typed", "go-text"}},
		{"less", vectorstore.Filter{Field: "amount", Operator: "lt", Value: 15}, []string{"go-typed"}},
		{"at-most", vectorstore.Filter{Field: "amount", Operator: "lte", Value: 15}, []string{"go-typed", "go-text"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			results, err := store.Query(ctx, vectorstore.Query{
				Collection: name, Embedding: []float64{1, 0}, Filters: []vectorstore.Filter{test.filter},
			})
			if err != nil {
				t.Fatal(err)
			}
			var ids []string
			for _, result := range results {
				ids = append(ids, result.Record.ID)
			}
			if !slices.Equal(ids, test.want) {
				t.Errorf("filter returned %v, want %v", ids, test.want)
			}
		})
	}
}
