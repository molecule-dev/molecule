package quizgeneration

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

type scriptedQuiz struct {
	reply string
	call  ai.Chat
}

func (*scriptedQuiz) Name() string { return "go-fixture" }

func (p *scriptedQuiz) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	p.call = call
	if p.reply == "go-fail" {
		return emit(ai.Event{Type: "error", Content: "go-private"})
	}
	if err := emit(ai.Event{Type: "text", Content: p.reply}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done"})
}

func TestQuizGenerationValidatesQuestionsAndFailureShape(t *testing.T) {
	chat := &scriptedQuiz{reply: "Answer:\n```json\n{\"source_summary\":\"go-summary\",\"questions\":[" +
		`{"id":"go-1","type":"multiple_choice","prompt":"Go type?","options":["A","B"],"answer":"B","difficulty":"medium"},
		{"id":"go-1","type":"short_answer","prompt":"Duplicate?","answer":"A"},
		{"id":"go-bad-json-type","type":"short_answer","prompt":false,"answer":"B"},
		{"id":"go-2","type":"short_answer","prompt":"Go keyword?","answer":"go"},
		{"id":"go-3","type":"multiple_choice","prompt":"Bad choice?","options":["A","B"],"answer":"C"},
		{"id":"go-4","type":"go-unknown","prompt":"Bad format?","answer":"C"}]}` + "\n```"}
	generator := New(nil, chat)
	quiz, err := generator.GenerateQuiz(t.Context(), Generation{Source: "Go is a programming language.", Model: "go-model"})
	if err != nil || len(quiz.Questions) != 2 || quiz.Questions[0].ID != "go-1" || quiz.Questions[1].ID != "go-2" || quiz.SourceSummary != "go-summary" {
		t.Fatal("expected only valid and distinct requested question types")
	}
	if chat.call.Model != "go-model" || len(chat.call.Messages) != 2 || !strings.Contains(*chat.call.Messages[1].Text, `"questionCount":5`) ||
		!strings.Contains(*chat.call.Messages[1].Text, `"difficulty":"medium"`) {
		t.Fatal("quiz defaults or model override were lost")
	}
	chat.reply = "go-fail"
	quiz, err = generator.GenerateQuiz(t.Context(), Generation{Source: "go-source"})
	if err != nil || quiz.Questions == nil || len(quiz.Questions) != 0 {
		t.Fatal("provider failure must return the published empty-questions shape")
	}
	if _, err := New(nil, nil).GenerateQuiz(t.Context(), Generation{Source: "go-source"}); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("required provider did not produce a configuration failure")
	}
}

func TestQuizGradesCannotExceedTrustedQuizAndSubmissions(t *testing.T) {
	quiz := Quiz{Questions: []Question{
		{ID: "go-1", Type: MultipleChoice, Prompt: "Choose B", Options: []string{"A", "B"}, Answer: "B"},
		{ID: "go-2", Type: ShortAnswer, Prompt: "Describe C", Answer: "C is a letter"},
		{ID: "go-3", Type: TrueFalse, Prompt: "Something true", Answer: "true"},
	}}
	responses := []Response{{QuestionID: "go-1", Submitted: "A"}, {QuestionID: "go-2", Submitted: "C"}}
	chat := &scriptedQuiz{reply: `[{"question_id":"go-2","submitted":"replacement","correct":false,"score":0.65,"feedback":"go-partial"},
		{"question_id":"go-1","correct":"mismatched-type","score":1},{"question_id":"go-1","score":1},
		{"question_id":"go-2","correct":true,"score":1},{"question_id":"go-3","correct":true,"score":1},
		{"question_id":"go-1","correct":true,"score":1,"feedback":"incorrect feedback"},{"question_id":"go-unknown","score":10}]`}
	generator := New(nil, chat)
	grade, err := generator.GradeResponses(t.Context(), quiz, responses, "go-model")
	if err != nil || grade.Total != 3 || grade.Earned != 0.65 || grade.Percentage != 22 || len(grade.Responses) != 2 ||
		grade.Responses[0].QuestionID != "go-1" || grade.Responses[0].Correct || grade.Responses[0].Feedback != "" ||
		grade.Responses[1].QuestionID != "go-2" || grade.Responses[1].Submitted != "C" || grade.Responses[1].Feedback != "go-partial" {
		t.Fatal("provider generated grades for unsubmitted answers, repeated scores or overrode trusted data")
	}
	chat.reply = "This is invalid output."
	grade, err = generator.GradeResponses(t.Context(), quiz, responses, "go-model")
	if err != nil || grade.Total != 3 || grade.Responses == nil || len(grade.Responses) != 0 || grade.Earned != 0 || grade.Percentage != 0 {
		t.Fatal("malformed grade did not preserve the published empty-response shape")
	}
	if _, err := generator.GradeResponses(t.Context(), quiz, []Response{responses[0], responses[0]}, "go-model"); !errors.Is(err, ErrInput) {
		t.Fatal("duplicate student responses were accepted")
	}
}

func TestQuizGenerationAllFormatsAndBoundProvider(t *testing.T) {
	chat := &scriptedQuiz{reply: `{"questions":[{"id":"go-tf","type":"true_false","prompt":"A week has seven days.","answer":"true"},
		{"id":"go-fill","type":"fill_in_the_blank","prompt":"A week has ___ days.","answer":"seven"}],"source_summary":false}`}
	registry := new(bond.Registry)
	if err := errors.Join(
		bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-primary", chat),
		bond.RegisterNamed[ai.Provider](registry, ai.Category, "go-secondary", &scriptedQuiz{}),
	); err != nil {
		t.Fatal(err)
	}
	g := New(registry, nil)
	request := Generation{Source: "A week has seven days.", Count: 2, Types: []QuestionType{TrueFalse, FillInBlank}, Difficulty: Easy, Model: "go-model"}
	if _, err := g.GenerateQuiz(t.Context(), request); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("quiz generation did not reject an ambiguous provider registry")
	}
	if err := bond.Register[ai.Provider](registry, ai.Category, chat); err != nil {
		t.Fatal(err)
	}
	quiz, err := g.GenerateQuiz(t.Context(), request)
	if err != nil || len(quiz.Questions) != 2 || quiz.Questions[0].Type != TrueFalse || quiz.Questions[1].Type != FillInBlank || quiz.SourceSummary != "" ||
		chat.call.Temperature == nil || *chat.call.Temperature != 0.3 || !strings.Contains(*chat.call.Messages[1].Text, `"difficulty":"easy"`) {
		t.Fatal("quiz generation lost optional format contracts, defaults, or a valid question")
	}
	chat.reply = `[{"question_id":"go-tf","correct":false,"score":0},{"question_id":"go-fill","correct":true,"score":1}]`
	grade, err := g.GradeResponses(t.Context(), quiz, []Response{{QuestionID: "go-tf", Submitted: "True"}, {QuestionID: "go-fill", Submitted: "seven"}}, "go-model")
	if err != nil || grade.Total != 2 || grade.Earned != 2 || grade.Percentage != 100 || len(grade.Responses) != 2 || !grade.Responses[0].Correct {
		t.Fatal("trusted true/false grading or blank answer scoring lost its wire shape")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := g.GenerateQuiz(canceled, request); !errors.Is(err, context.Canceled) {
		t.Fatal("quiz generation ignored cancellation")
	}
}

func TestOpenAIQuizGenerationLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	generator := New(nil, chat)
	quiz, err := generator.GenerateQuiz(t.Context(), Generation{Source: "A calendar week has seven days.", Count: 1, Types: []QuestionType{ShortAnswer}})
	if err != nil || len(quiz.Questions) != 1 || quiz.Questions[0].Type != ShortAnswer || quiz.Questions[0].Answer == "" {
		t.Fatal("live OpenAI did not generate the requested quiz")
	}
	q := quiz.Questions[0]
	grade, err := generator.GradeResponses(t.Context(), quiz, []Response{{QuestionID: q.ID, Submitted: q.Answer}}, "")
	if err != nil || len(grade.Responses) != 1 || grade.Total != 1 || grade.Earned != 1 || grade.Percentage != 100 || !grade.Responses[0].Correct {
		t.Fatal("live OpenAI did not grade the generated answer key")
	}
}
