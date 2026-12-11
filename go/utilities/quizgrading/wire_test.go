package quizgrading_test

import (
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/quizgrading"
)

func TestQuizWireEnforcesQuestionAndAnswerShape(t *testing.T) {
	for _, fixture := range []struct {
		question, answer string
		points           float64
		correct          bool
	}{
		{`{"kind":"multi-choice","payload":{"correctIndices":[0,1],"optionCount":4,"allowPartial":true},"points":4}`, `[0]`, 2, false},
		{`{"kind":"true-false","payload":{"correct":false}}`, `false`, 1, true},
		{`{"kind":"type-answer","payload":{"acceptedAnswers":["go-café"]}}`, `" GO-CAFE "`, 1, true},
		{`{"kind":"fill-blank","payload":{"blanks":[{"acceptedAnswers":["go-first"]},{"acceptedAnswers":["go-second"]}]}}`, `["go-first"]`, .5, false},
		{`{"kind":"numeric","payload":{"correct":0,"tolerance":0.25},"points":3}`, `0.25`, 3, true},
		{`{"kind":"matching","payload":{"pairs":{"go-a":"go-one","go-b":"go-two"}}}`, `{"go-a":"go-one"}`, .5, false},
	} {
		result, err := quizgrading.GradeJSON([]byte(fixture.question), []byte(fixture.answer), quizgrading.TimingOptions{})
		if err != nil || result.Points != fixture.points || result.Correct != fixture.correct {
			t.Fatal("wire questions did not reach the corresponding typed grader")
		}
	}
	for _, fixture := range []struct{ question, answer string }{
		{`{"kind":"true-false","payload":{}}`, `false`},
		{`{"kind":"numeric","payload":{"correct":0}}`, `null`},
		{`{"kind":"matching","payload":{"pairs":{"go-a":null}}}`, `{"go-a":"go-b"}`},
		{`{"kind":"fill-blank","payload":{"blanks":[]}}`, `[]`},
		{`{"kind":"true-false","payload":{"correct":false,"unknown":true}}`, `false`},
		{`{"kind":"true-false","payload":{"correct":true}}`, `"true"`},
		{`{"kind":"true-false","payload":{"correct":true},"timeLimitMs":-3}`, `true`},
		{`{"kind":"unknown","payload":{}}`, `true`},
	} {
		if _, err := quizgrading.GradeJSON([]byte(fixture.question), []byte(fixture.answer), quizgrading.TimingOptions{}); !errors.Is(err, quizgrading.ErrQuestionWire) {
			t.Fatal("untrusted question or wrong answer type was silently accepted")
		}
	}
	timing, err := quizgrading.DecodeTimingOptions([]byte(`{"elapsedMs":500,"speedBonusMaxFactor":0.5}`))
	if err != nil {
		t.Fatal(err)
	}
	result, err := quizgrading.GradeJSON([]byte(`{"kind":"true-false","payload":{"correct":true},"points":2,"timeLimitMs":1000}`), []byte(`true`), timing)
	if err != nil || result.Points != 2.5 {
		t.Fatal("question and submission timing did not apply the bounded speed multiplier")
	}
	if _, err := quizgrading.DecodeTimingOptions([]byte(`{"elapsedMs":null}`)); !errors.Is(err, quizgrading.ErrQuestionWire) {
		t.Fatal("null submission timing was accepted")
	}
	var unanswered *quizgrading.TrueFalse
	if _, err := quizgrading.GradeBase(unanswered, false); err == nil {
		t.Fatal("nil typed question was accepted")
	}
}
