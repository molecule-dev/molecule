package rankscore_test

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/rankscore"
)

func TestRankingMatchesTypeScriptContract(t *testing.T) {
	data, err := os.ReadFile("testdata/contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Rankings []struct {
			Item     rankscore.Item
			Context  rankscore.Context
			Expected map[rankscore.Algorithm]float64
		}
		Epoch []struct {
			Value    json.RawMessage
			Expected float64
		}
		SignChecks []struct {
			Value    float64
			Expected int
		}
		Hours []struct{ Then, Now, Expected float64 }
	}
	if err := json.Unmarshal(data, &fixture); err != nil || len(fixture.Rankings) != 18 {
		t.Fatalf("decode reference fixtures: %v", err)
	}
	for _, row := range fixture.Rankings {
		for algorithm, want := range row.Expected {
			got, err := rankscore.Calculate(algorithm, row.Item, row.Context)
			if err != nil || math.IsNaN(got) || math.Abs(got-want) > 1e-12*max(1, math.Abs(want)) {
				t.Errorf("%s = %g, wanted %g: %v", algorithm, got, want, err)
			}
		}
	}
	for _, test := range fixture.Epoch {
		var input any
		reader := json.NewDecoder(bytes.NewReader(test.Value))
		reader.UseNumber()
		if err := reader.Decode(&input); err != nil {
			t.Fatal(err)
		}
		if got, err := rankscore.ToEpochMilliseconds(input); err != nil || got != test.Expected {
			t.Errorf("timestamp %s = %g, wanted %g: %v", test.Value, got, test.Expected, err)
		}
	}
	for _, test := range fixture.SignChecks {
		if rankscore.Sign(test.Value) != test.Expected {
			t.Fatalf("wrong sign for %g", test.Value)
		}
	}
	for _, test := range fixture.Hours {
		if rankscore.HoursBetween(test.Then, test.Now) != test.Expected {
			t.Fatal("signed elapsed hours changed")
		}
	}
	if _, err := rankscore.ToEpochMilliseconds("invalid date"); err == nil {
		t.Fatal("invalid timestamp accepted")
	}
	if _, err := rankscore.ToEpochMilliseconds(math.Inf(1)); err == nil {
		t.Fatal("infinite timestamp accepted")
	}
}

func TestRankingContract(t *testing.T) {
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	item := rankscore.Item{Ups: 15, Downs: 3, CreatedAt: now.Add(-3 * time.Hour)}
	ctx := rankscore.Context{Now: now}
	for _, formula := range []struct {
		algorithm rankscore.Algorithm
		want      float64
	}{
		{rankscore.HackerNews, 11 / math.Pow(5, 1.8)},
		{rankscore.RedditHot, math.Log10(12) - 10800.0/45000},
		{rankscore.RedditBest, 0.6941523846962560},
		{rankscore.RedditControversial, 3.6},
		{rankscore.Recency, 1 / math.Pow(5, 1.8)},
		{rankscore.Score, 12},
	} {
		result, err := rankscore.Calculate(formula.algorithm, item, ctx)
		if err != nil || math.Abs(result-formula.want) > 0.000001 {
			t.Errorf("%s score %.10f, want %.10f (%v)", formula.algorithm, result, formula.want, err)
		}
	}
	if _, err := rankscore.Calculate("unknown", item, ctx); err == nil {
		t.Fatal("unknown ranking algorithm accepted")
	}
	if rankscore.Best(rankscore.Item{}) != 0 || rankscore.Controversial(rankscore.Item{Ups: 15}) != 0 {
		t.Fatal("zero votes and no dissent handled incorrectly")
	}
}
