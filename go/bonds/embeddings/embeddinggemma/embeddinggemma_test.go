package embeddinggemma

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
)

type recordingEngine struct{ calls [][]InferenceInput }

func (e *recordingEngine) Infer(_ context.Context, batch []InferenceInput) ([][]float64, error) {
	e.calls = append(e.calls, batch)
	vectors := make([][]float64, len(batch))
	for i := range batch {
		vectors[i] = make([]float64, 768)
		vectors[i][0], vectors[i][1] = 0.3, 0.4
		vectors[i][256] = math.Sqrt(0.75)
	}
	return vectors, nil
}

func (*recordingEngine) Close() error { return nil }

func TestGemmaPrefixesAndMatryoshka(t *testing.T) {
	engine := &recordingEngine{}
	provider, err := New(Config{Dimensions: 128, Task: embeddings.Search, BatchSize: 2, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Embed(t.Context(), []string{"Go query", "title: prewritten | text: A report", "Last"}, embeddings.Options{InputType: embeddings.QueryInput})
	if err != nil || len(engine.calls) != 2 || len(result.Vectors) != 3 || len(result.Vectors[0]) != 128 || result.Usage != (embeddings.Usage{}) {
		t.Fatalf("prefixing or truncated response failed: %v", err)
	}
	if *engine.calls[0][0].Text != "task: search result | query: Go query" || *engine.calls[0][1].Text != "title: prewritten | text: A report" ||
		math.Abs(result.Vectors[0][0]-0.6) > 1e-12 || math.Abs(result.Vectors[0][1]-0.8) > 1e-12 {
		t.Fatal("query prefix, preformatted text or truncation norm differs")
	}
	if _, err := provider.Embed(t.Context(), []string{"document"}, embeddings.Options{Task: embeddings.QuestionAnswering}); err != nil || *engine.calls[2][0].Text != "title: none | text: document" {
		t.Fatalf("document prefix: %v", err)
	}
	if _, err := provider.Embed(t.Context(), []string{"pair"}, embeddings.Options{Task: embeddings.Similarity}); err != nil || *engine.calls[3][0].Text != "task: sentence similarity | query: pair" {
		t.Fatalf("symmetric task prefix: %v", err)
	}
	if _, err := provider.Embed(t.Context(), []string{"invalid"}, embeddings.Options{Dimensions: 300}); err == nil {
		t.Fatal("accepted a dimension the model was never trained for")
	}
	if vector, err := provider.EmbedQuery(t.Context(), "go-index lookup"); err != nil || len(vector) != 128 ||
		*engine.calls[4][0].Text != "task: search result | query: go-index lookup" {
		t.Fatal("query helper did not use the configured task and dimensions")
	}
	if vectors, err := provider.EmbedDocuments(t.Context(), []string{"go-first", "go-second"}); err != nil || len(vectors) != 2 ||
		*engine.calls[5][0].Text != "title: none | text: go-first" || *engine.calls[5][1].Text != "title: none | text: go-second" {
		t.Fatal("document helper did not prefix and preserve document order")
	}
	if vectors, err := provider.EmbedDocuments(t.Context(), nil); err != nil || vectors == nil || len(vectors) != 0 || len(engine.calls) != 6 {
		t.Fatal("the empty document helper invoked inference or returned a nil list")
	}
	if result, err := provider.Embed(t.Context(), nil, embeddings.Options{Dimensions: 300}); err != nil || result.Vectors == nil || len(result.Vectors) != 0 || len(engine.calls) != 6 {
		t.Fatal("an empty text batch should return before inference and dimensions checks")
	}
}

func TestGemmaTypedMediaAndScope(t *testing.T) {
	var fixture bytes.Buffer
	if err := png.Encode(&fixture, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	engine := &recordingEngine{}
	provider, err := New(Config{Modalities: []embeddings.Modality{embeddings.Image, embeddings.Image, embeddings.Audio}, Engine: engine,
		ResolveMedia: func(_ context.Context, media embeddings.Media) ([]byte, error) {
			if media.URI != "go-uploads/photo.png" {
				t.Fatal("resolver got unexpected reference")
			}
			return fixture.Bytes(), nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(provider.Modalities(), []embeddings.Modality{embeddings.Text, embeddings.Image, embeddings.Audio}) {
		t.Fatal("configured modalities were not deduplicated")
	}
	trusted := embeddings.Media{URI: "go-uploads/photo.png", MIMEType: "image/png"}
	result, err := provider.EmbedContent(t.Context(), []embeddings.Content{{Text: "Describe", Image: &trusted}}, embeddings.Options{})
	if err != nil || len(result.Vectors) != 1 || len(result.Vectors[0]) != 768 || len(engine.calls) != 1 ||
		*engine.calls[0][0].Text != "title: none | text: Describe <|image|>" || !bytes.Equal(engine.calls[0][0].Image, fixture.Bytes()) {
		t.Fatalf("multimodal inference did not receive validated bytes and a marker: %v", err)
	}
	for _, invalid := range []embeddings.Content{{Video: &trusted}, {Audio: &embeddings.Media{MIMEType: "audio/mpeg", Bytes: []byte("unapproved")}},
		{Image: &embeddings.Media{MIMEType: "image/jpeg", Bytes: fixture.Bytes()}}} {
		if _, err := provider.EmbedContent(t.Context(), []embeddings.Content{invalid}, embeddings.Options{}); err == nil {
			t.Fatal("invalid media passed validation")
		}
	}
	noResolver, err := New(Config{Modalities: []embeddings.Modality{embeddings.Image}, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := noResolver.EmbedContent(t.Context(), []embeddings.Content{{Image: &trusted}}, embeddings.Options{}); err == nil {
		t.Fatal("reference was accepted without an owned resolver")
	}
	if _, err := provider.EmbedContent(t.Context(), []embeddings.Content{{TextPresent: true}, {TextPresent: true, Image: &trusted}, {Image: &trusted}}, embeddings.Options{}); err != nil {
		t.Fatal(err)
	}
	if len(engine.calls) != 4 || *engine.calls[1][0].Text != "title: none | text: " ||
		*engine.calls[2][0].Text != "title: none | text:  <|image|>" || engine.calls[3][0].Text != nil {
		t.Fatal("explicit empty text and omitted text took the same inference path")
	}
}

func TestGemmaHelpersMatchPublishedProvider(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned published EmbeddingGemma provider")
	}
	type taskFixture struct {
		Task embeddings.Task
		Side embeddings.InputType
		Text string
	}
	var cases []taskFixture
	for _, task := range []embeddings.Task{embeddings.Search, embeddings.QuestionAnswering, embeddings.FactChecking, embeddings.CodeRetrieval,
		embeddings.Classification, embeddings.Clustering, embeddings.Similarity} {
		for _, side := range []embeddings.InputType{embeddings.QueryInput, embeddings.DocumentInput} {
			for _, text := range []string{"go embedding", "", "task: go-custom | query: text", "title: Go | text: agenda"} {
				cases = append(cases, taskFixture{task, side, text})
			}
		}
	}
	vector := make([]float64, 768)
	for index := range vector {
		vector[index] = float64(index%17-8) / 8192
	}
	input, err := json.Marshal(struct {
		Cases  []taskFixture
		Vector []float64
	}{cases, vector})
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import {readFileSync} from 'node:fs';
import {MATRYOSHKA_DIMENSIONS, applyTaskPrefix, isEmbeddingTask, truncateEmbedding} from '@molecule/api-ai-embeddings-embeddinggemma';
const {Cases, Vector} = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({
  dimensions: MATRYOSHKA_DIMENSIONS,
  prefixes: Cases.map(({Text, Task, Side}) => applyTaskPrefix(Text, Task, Side)),
  tasks: [...Cases.map(({Task}) => Task), 'go-invalid-task'].map(isEmbeddingTask),
  vectors: [...MATRYOSHKA_DIMENSIONS, 0, -2].map(dimensions => truncateEmbedding(Vector, dimensions)),
}));`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	output, err := command.Output()
	var published struct {
		Dimensions []int
		Prefixes   []string
		Tasks      []bool
		Vectors    [][]float64
	}
	if err != nil || json.Unmarshal(output, &published) != nil || len(published.Prefixes) != len(cases) ||
		len(published.Tasks) != len(cases)+1 || len(published.Vectors) != 6 {
		t.Fatalf("published helper fixture failed: %v", err)
	}
	for index, fixture := range cases {
		if IsEmbeddingTask(fixture.Task) != published.Tasks[index] || ApplyTaskPrefix(fixture.Text, fixture.Task, fixture.Side) != published.Prefixes[index] {
			t.Fatalf("prefix differs for %q / %q / %q", fixture.Task, fixture.Side, fixture.Text)
		}
	}
	if IsEmbeddingTask("go-invalid-task") != published.Tasks[len(cases)] {
		t.Fatal("unrecognized task check differs")
	}
	dimensions := MatryoshkaDimensions()
	if !reflect.DeepEqual(dimensions[:], published.Dimensions) {
		t.Fatal("supported dimensions differ")
	}
	for index, size := range append(dimensions[:], 0, -2) {
		actual := TruncateEmbedding(vector, size)
		if len(actual) != len(published.Vectors[index]) {
			t.Fatalf("output size differs for %d", size)
		}
		for coefficient, value := range actual {
			if math.Abs(value-published.Vectors[index][coefficient]) > 1e-12 {
				t.Fatalf("vector coefficient differs at dimension %d, index %d", size, coefficient)
			}
		}
	}
}

func TestGemmaONNXPythonReferenceLive(t *testing.T) {
	root, fixture := os.Getenv("MOLECULE_TEST_EMBEDDINGS_NODE_DIR"), os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_REFERENCE")
	if root == "" || fixture == "" {
		t.Skip("EmbeddingGemma ONNX runtime and Python reference fixture are not configured")
	}
	data, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	var reference struct {
		Texts   []string    `json:"texts"`
		Vectors [][]float64 `json:"vectors"`
	}
	if err := json.Unmarshal(data, &reference); err != nil || len(reference.Texts) == 0 || len(reference.Texts) != len(reference.Vectors) {
		t.Fatalf("invalid Python fixture: %v", err)
	}
	provider, err := New(Config{Model: DefaultModel, Dtype: "q8", NodeDir: root, CacheDir: os.Getenv("MOLECULE_TEST_EMBEDDINGS_CACHE"),
		LocalModelPath: os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH"), RequestTimeout: 5 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	result, err := provider.Embed(t.Context(), reference.Texts, embeddings.Options{})
	if err != nil || len(result.Vectors) != len(reference.Vectors) {
		t.Fatalf("live EmbeddingGemma output: %v", err)
	}
	for i, vector := range result.Vectors {
		expected := reference.Vectors[i]
		if len(vector) != 768 || len(expected) != len(vector) {
			t.Fatal("wrong ONNX or Python reference dimensions")
		}
		var dot, gotNorm, wantNorm float64
		for j, element := range vector {
			dot += element * expected[j]
			gotNorm += element * element
			wantNorm += expected[j] * expected[j]
		}
		if cosine := dot / math.Sqrt(gotNorm*wantNorm); !(cosine >= 0.999) {
			t.Fatalf("vector %d cosine %.6f falls below the Python parity contract", i, cosine)
		}
	}
}

func TestGemmaMultimodalONNXMatchesPublishedProvider(t *testing.T) {
	modules, modelPath := os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_NODE_DIR"), os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH")
	if modules == "" || modelPath == "" {
		t.Skip("requires the pinned published EmbeddingGemma provider and offline ONNX encoders")
	}
	bitmap := image.NewNRGBA(image.Rect(0, 0, 24, 32))
	for y := range bitmap.Bounds().Dy() {
		for x := range bitmap.Bounds().Dx() {
			bitmap.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 8), G: uint8(y * 7), B: 110, A: 255})
		}
	}
	var pngImage bytes.Buffer
	if err := png.Encode(&pngImage, bitmap); err != nil {
		t.Fatal(err)
	}
	wave := mediaReferenceWave()
	input, err := json.Marshal(map[string][]byte{"image": pngImage.Bytes(), "audio": wave})
	if err != nil {
		t.Fatal(err)
	}
	const description = "Go fixture with a color gradient and a short tone"
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()
	const program = `
import {readFileSync} from 'node:fs';
import {createProvider} from '@molecule/api-ai-embeddings-embeddinggemma';
const [localModelPath, text] = process.argv.slice(1);
const bytes = JSON.parse(readFileSync(0, 'utf8'));
const image = {data: Buffer.from(bytes.image, 'base64'), mimeType:'image/png'};
const audio = {data: Buffer.from(bytes.audio, 'base64'), mimeType:'audio/wav'};
const provider = createProvider({localModelPath, allowRemoteModels:false, modalities:['text','image','audio'], device:'cpu', dtype:'q8'});
process.stdout.write(JSON.stringify(await provider.embedContent({inputs:[{image},{audio},{text,image,audio},{text:''},{text:'',image}], dimensions:128})));`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, modelPath, description)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	publishedOutput, err := command.Output()
	var published embeddings.Result
	if err != nil || json.Unmarshal(publishedOutput, &published) != nil || len(published.Vectors) != 5 {
		if failure, ok := err.(*exec.ExitError); ok {
			t.Logf("Published provider diagnostics with synthetic media: %s", failure.Stderr)
		}
		t.Fatal("the published provider could not embed all offline inputs")
	}
	allowRemote := false
	provider, err := New(Config{Model: DefaultModel, Dtype: "q8", Device: "cpu", NodeDir: modules, LocalModelPath: modelPath,
		AllowRemoteModels: &allowRemote, Modalities: []embeddings.Modality{embeddings.Image, embeddings.Audio}, RequestTimeout: 3 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	imageMedia := &embeddings.Media{Bytes: pngImage.Bytes(), MIMEType: "image/png"}
	audioMedia := &embeddings.Media{Bytes: wave, MIMEType: "audio/wav"}
	actual, err := provider.EmbedContent(ctx, []embeddings.Content{
		{Image: imageMedia}, {Audio: audioMedia}, {Text: description, Image: imageMedia, Audio: audioMedia},
		{TextPresent: true}, {TextPresent: true, Image: imageMedia},
	}, embeddings.Options{Dimensions: 128})
	if err != nil || len(actual.Vectors) != len(published.Vectors) || actual.Model != published.Model || actual.Usage != published.Usage {
		t.Fatalf("Go changed the published multimodal result envelope: %v", err)
	}
	for i, name := range []string{"image", "audio", "interleaved text, image and audio", "empty text", "empty text and image"} {
		got, want := actual.Vectors[i], published.Vectors[i]
		if len(got) != 128 || len(want) != 128 {
			t.Fatalf("%s did not return a 128-dimensional vector", name)
		}
		var dot, gotNorm, wantNorm float64
		for j, component := range got {
			dot += component * want[j]
			gotNorm += component * component
			wantNorm += want[j] * want[j]
		}
		if cosine := dot / math.Sqrt(gotNorm*wantNorm); !(cosine >= 0.999) {
			t.Errorf("%s cosine %.6f falls below the published comparison threshold", name, cosine)
		}
	}
}

func mediaReferenceWave() []byte {
	const rate, frames = 16000, 3200
	wave := make([]byte, 44+2*frames)
	copy(wave, "RIFF")
	binary.LittleEndian.PutUint32(wave[4:], uint32(len(wave)-8))
	copy(wave[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wave[16:], 16)
	binary.LittleEndian.PutUint16(wave[20:], 1)
	binary.LittleEndian.PutUint16(wave[22:], 1)
	binary.LittleEndian.PutUint32(wave[24:], rate)
	binary.LittleEndian.PutUint32(wave[28:], rate*2)
	binary.LittleEndian.PutUint16(wave[32:], 2)
	binary.LittleEndian.PutUint16(wave[34:], 16)
	copy(wave[36:], "data")
	binary.LittleEndian.PutUint32(wave[40:], frames*2)
	for index := range frames {
		sample := int16(12000 * math.Sin(2*math.Pi*440*float64(index)/rate))
		binary.LittleEndian.PutUint16(wave[44+index*2:], uint16(sample))
	}
	return wave
}

func TestGemmaConfigEnvValidationAndPrefixToggle(t *testing.T) {
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL", "onnx-community/custom-gemma")
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE", "fp16")
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE", "wasm")
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES", "image, audio")
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS", "256")
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK", string(embeddings.CodeRetrieval))
	t.Setenv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE", "4")

	engine := &recordingEngine{}
	disablePrefixes := false
	provider, err := New(Config{Engine: engine, ApplyPrefixes: &disablePrefixes})
	if err != nil {
		t.Fatal(err)
	}
	if provider.Name() != "embeddinggemma" {
		t.Fatalf("unexpected provider name: %q", provider.Name())
	}
	if !reflect.DeepEqual(provider.Modalities(), []embeddings.Modality{embeddings.Text, embeddings.Image, embeddings.Audio}) {
		t.Fatalf("env modalities not loaded: %+v", provider.Modalities())
	}
	res, err := provider.Embed(t.Context(), []string{"raw text"}, embeddings.Options{InputType: embeddings.QueryInput})
	if err != nil || res.Model != "onnx-community/custom-gemma" || len(res.Vectors) != 1 || len(res.Vectors[0]) != 256 ||
		*engine.calls[0][0].Text != "raw text" {
		t.Fatalf("env config or ApplyPrefixes=false failed: res=%+v err=%v", res, err)
	}
	if _, err := provider.EmbedQuery(t.Context(), "raw query"); err != nil || *engine.calls[1][0].Text != "raw query" {
		t.Fatalf("EmbedQuery with ApplyPrefixes=false prefixed text: %v", err)
	}
	if _, err := provider.EmbedDocuments(t.Context(), []string{"raw doc"}); err != nil || *engine.calls[2][0].Text != "raw doc" {
		t.Fatalf("EmbedDocuments with ApplyPrefixes=false prefixed text: %v", err)
	}

	// Non-nil empty Modalities slice ignores env MODALITIES and stays text-only.
	textOnly, err := New(Config{Engine: engine, Modalities: []embeddings.Modality{}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(textOnly.Modalities(), []embeddings.Modality{embeddings.Text}) {
		t.Fatalf("explicit empty Modalities slice did not stay text-only: %+v", textOnly.Modalities())
	}

	// Config validation errors.
	for name, cfg := range map[string]Config{
		"video modality":   {Engine: engine, Modalities: []embeddings.Modality{embeddings.Video}},
		"invalid dtype":    {Engine: engine, Dtype: "int2"},
		"invalid device":   {Engine: engine, Device: "tpu"},
		"invalid task":     {Engine: engine, Task: embeddings.Task("unknown")},
		"invalid dims":     {Engine: engine, Dimensions: 384},
		"negative timeout": {Engine: engine, RequestTimeout: -time.Second},
	} {
		if _, err := New(cfg); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}

	// Zero-vector TruncateEmbedding returns zero vector without NaN.
	zero := make([]float64, 768)
	truncated := TruncateEmbedding(zero, 128)
	if len(truncated) != 128 || math.IsNaN(truncated[0]) || truncated[0] != 0 {
		t.Fatalf("zero vector truncation produced unexpected output: %v", truncated[:4])
	}
	if err := provider.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
}

func TestGemmaEmbedContentMarkersAndModalities(t *testing.T) {
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	img := &embeddings.Media{Bytes: pngBuf.Bytes(), MIMEType: "image/png"}
	aud := &embeddings.Media{Bytes: mediaReferenceWave(), MIMEType: "audio/wav"}

	engine := &recordingEngine{}
	disablePrefixes := false
	provider, err := New(Config{
		Modalities:    []embeddings.Modality{embeddings.Image, embeddings.Audio},
		ApplyPrefixes: &disablePrefixes,
		Engine:        engine,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Empty content slice still validates dimensions and skips inference when valid.
	if _, err := provider.EmbedContent(t.Context(), []embeddings.Content{}, embeddings.Options{Dimensions: 300}); err == nil {
		t.Fatal("empty EmbedContent did not validate dimensions")
	}
	emptyRes, err := provider.EmbedContent(t.Context(), []embeddings.Content{}, embeddings.Options{Dimensions: 128})
	if err != nil || len(emptyRes.Vectors) != 0 || len(engine.calls) != 0 {
		t.Fatalf("empty valid EmbedContent failed or called engine: %+v %v", emptyRes, err)
	}

	// Existing <|image|> / <|audio|> markers are not duplicated; missing markers are appended.
	_, err = provider.EmbedContent(t.Context(), []embeddings.Content{
		{Text: "Look <|image|> and listen <|audio|>", Image: img, Audio: aud},
		{Text: "Combined", Image: img, Audio: aud},
	}, embeddings.Options{})
	if err != nil || len(engine.calls) != 2 {
		t.Fatalf("combined multimodal EmbedContent failed: %v", err)
	}
	if *engine.calls[0][0].Text != "Look <|image|> and listen <|audio|>" {
		t.Fatalf("existing markers were duplicated: %q", *engine.calls[0][0].Text)
	}
	if *engine.calls[1][0].Text != "Combined <|image|> <|audio|>" {
		t.Fatalf("missing markers were not appended: %q", *engine.calls[1][0].Text)
	}

	// Text-only provider rejects unloaded image and audio modalities.
	textOnly, err := New(Config{Modalities: []embeddings.Modality{}, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := textOnly.EmbedContent(t.Context(), []embeddings.Content{{Image: img}}, embeddings.Options{}); err == nil {
		t.Fatal("text-only provider accepted image input")
	}
	if _, err := textOnly.EmbedContent(t.Context(), []embeddings.Content{{Audio: aud}}, embeddings.Options{}); err == nil {
		t.Fatal("text-only provider accepted audio input")
	}
}
