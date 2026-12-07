package rankscore_test

import (
	"math"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/rankscore"
)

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
