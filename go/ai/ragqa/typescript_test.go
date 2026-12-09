package ragqa

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/memory"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/utilities/semanticsearch"
)

func TestRAGQAWithPublishedTypeScriptReference(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_RAG_QA_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript RAG fixture")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	const program = `
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const load = (name) => import(pathToFileURL(join(process.argv[1], 'node_modules', '@molecule', name, 'dist', 'index.js')));
const { indexDocument, retrieve, answerQuestion, deleteDocument } = await load('api-ai-rag-qa');
const { setProvider: setAI } = await load('api-ai');
const { setProvider: setEmbeddings } = await load('api-ai-embeddings');
const { setProvider: setVectorStore } = await load('api-ai-vector-store');
const collection = 'go-bilingual-rag';
const filter = [{field:'team', operator:'eq', value:'go-blue'}];
const question = 'What time does the station open?';
const promptTemplate = 'Excerpts:\n{{CONTEXT}}\nRequest: {{QUESTION}}';
const document = {collection, documentId:'go-reference', text:'The blue field station opens at 09:00 UTC. 🌍', metadata:{team:'go-blue', document_id:'go-fake'}};
const rows = new Map();
let prompt, model, temperature, calls = 0;
setAI({name:'go-reference', async *chat(params) {
  assert.equal(params.messages.length, 1);
  assert.equal(params.messages[0].role, 'user');
  ({model, temperature} = params);
  prompt = params.messages[0].content;
  calls++;
  yield {type:'text', content:'Go data '};
  yield {type:'text', content:'[1]'};
  yield {type:'done'};
}});
setEmbeddings({name:'go-reference', async embedDocuments(documents){return documents.map(()=>[1,0]);},
  async embedQuery(query){assert.equal(query, question); return [1,0];}});
setVectorStore({name:'go-reference',
  async upsert(input) {
    assert.equal(input.collection, collection);
    for (const item of input.records) {
      assert.deepEqual(item.embedding, [1,0]);
      rows.set(item.id, item);
    }
  },
  async query(input) {
    assert.equal(input.collection, collection);
    assert.equal(input.topK, 5);
    assert.deepEqual(input.filter, filter);
    assert.deepEqual(input.embedding, [1,0]);
    return [...rows.values()].filter((record)=>record.metadata.team==='go-blue').map((record)=>({record,score:1}));
  },
  async delete(input) {
    assert.equal(input.collection, collection);
    assert.deepEqual(input.ids, ['go-reference::0','go-reference::1','go-reference::2','go-reference::3','go-reference::4']);
    for (const id of input.ids) rows.delete(id);
  },
});
const ids = await indexDocument(document);
await indexDocument({collection, documentId:'go-other', text:'Another station.', metadata:{team:'go-green'}});
const hits = await retrieve({collection, query:question, filter});
const input = {collection, question, filter, promptTemplate, model:'go-model'};
const answer = await answerQuestion(input);
await deleteDocument({collection, documentId:document.documentId, maxChunks:5});
const after = await answerQuestion(input);
console.log(JSON.stringify({ids,hits,answer,after,prompt,model,temperature,calls}));
`
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", program, reference)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	rawReference, err := command.Output()
	if err != nil {
		t.Fatalf("the pinned published TypeScript RAG fixture failed: %v", err)
	}
	ctx := t.Context()
	const collection = "go-bilingual-rag"
	const question = "What time does the station open?"
	chat := new(fixtureCompletion)
	store := New(nil, semanticsearch.Service{Embeddings: fixtureEmbedder{}, Vectors: new(memory.Provider)}, chat)
	ids, err := store.IndexDocument(ctx, IndexInput{Collection: collection, DocumentID: "go-reference",
		Text: "The blue field station opens at 09:00 UTC. 🌍", Metadata: map[string]any{"team": "go-blue", "document_id": "go-fake"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.IndexDocument(ctx, IndexInput{Collection: collection, DocumentID: "go-other", Text: "Another station.",
		Metadata: map[string]any{"team": "go-green"}}); err != nil {
		t.Fatal(err)
	}
	filter := []vectorstore.Filter{{Field: "team", Operator: "eq", Value: "go-blue"}}
	hits, err := store.Retrieve(ctx, RetrievalInput{Collection: collection, Query: question, Filters: filter})
	if err != nil {
		t.Fatal(err)
	}
	input := AnswerInput{Collection: collection, Question: question, Filters: filter, PromptTemplate: "Excerpts:\n{{CONTEXT}}\nRequest: {{QUESTION}}", Model: "go-model"}
	answer, err := store.AnswerQuestion(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteDocument(ctx, collection, "go-reference", 5); err != nil {
		t.Fatal(err)
	}
	after, err := store.AnswerQuestion(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(chat.last.Messages) == 0 {
		t.Fatal("the Go reference never invoked the completion provider")
	}
	message := chat.last.Messages[len(chat.last.Messages)-1]
	rawGo, err := json.Marshal(map[string]any{
		"ids": ids, "hits": hits, "answer": answer, "after": after, "prompt": message.Text,
		"model": chat.last.Model, "temperature": chat.last.Temperature, "calls": chat.calls,
	})
	if err != nil {
		t.Fatal(err)
	}
	var expected, actual any
	if json.Unmarshal(rawReference, &expected) != nil || json.Unmarshal(rawGo, &actual) != nil || !reflect.DeepEqual(expected, actual) {
		t.Fatalf("Go index, retrieval, answer or deletion response diverged from published TypeScript\nTypeScript: %s\nGo: %s", rawReference, rawGo)
	}
}
