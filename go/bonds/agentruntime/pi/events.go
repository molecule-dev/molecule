package pi

import (
	"encoding/json"
	"iter"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/internal/agentruntime"
)

type usage struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
}

type event struct {
	Kind    string `json:"type"`
	Success *bool  `json:"success"`
	Message struct {
		Role       string `json:"role"`
		Provider   string `json:"provider"`
		Model      string `json:"model"`
		StopReason string `json:"stopReason"`
		Usage      *usage `json:"usage"`
		Content    []struct {
			Type string          `json:"type"`
			Text json.RawMessage `json:"text"`
		} `json:"content"`
	} `json:"message"`
	Compaction struct {
		Usage *usage `json:"usage"`
	} `json:"result"`
}

// SplitJSONLRecords keeps each nonblank record with its original spacing.
func SplitJSONLRecords(stdout string) []string {
	return slices.AppendSeq([]string{}, jsonlRecords(stdout))
}

func jsonlRecords(stdout string) iter.Seq[string] {
	return func(yield func(string) bool) {
		for line := range strings.SplitSeq(stdout, "\n") {
			line = strings.TrimSuffix(line, "\r")
			if strings.TrimSpace(line) != "" && !yield(line) {
				return
			}
		}
	}
}

func summarize(stdout, expectedModel string) agentruntime.Summary {
	var result agentruntime.Summary
	if len(stdout) > 2<<20 {
		return result
	}
	var session, settled, retryFailed, wrongModel bool
	var stopReason string
	records := 0
	for line := range jsonlRecords(stdout) {
		records++
		var message event
		if json.Unmarshal([]byte(line), &message) != nil {
			continue
		}
		switch message.Kind {
		case "session":
			if records == 1 {
				session = true
			}
		case "agent_settled":
			settled = true
		case "auto_retry_end":
			if message.Success != nil {
				retryFailed = !*message.Success
			}
		case "compaction_end":
			addUsage(&result, message.Compaction.Usage)
		case "message_end":
			if message.Message.Role != "assistant" {
				continue
			}
			addUsage(&result, message.Message.Usage)
			stopReason = message.Message.StopReason
			if message.Message.Provider != "" && message.Message.Model != "" && message.Message.Provider+"/"+message.Message.Model != expectedModel {
				wrongModel = true
			}
			var text []string
			for _, part := range message.Message.Content {
				var value *string
				if part.Type == "text" && json.Unmarshal(part.Text, &value) == nil && value != nil {
					text = append(text, *value)
				}
			}
			result.Text = strings.Join(text, "\n\n")
		}
	}
	result.Complete = session && settled && !retryFailed && !wrongModel && stopReason == "stop"
	result.Cancelled = session && settled && !wrongModel && stopReason == "aborted"
	return result
}

func addUsage(output *agentruntime.Summary, item *usage) {
	if item == nil || item.Input < 0 || item.Output < 0 || item.CacheRead < 0 || item.CacheWrite < 0 {
		return
	}
	if output.Usage == nil {
		output.Usage = &agentrun.Usage{}
	}
	const largest = int64(1<<63 - 1)
	output.Usage.InputTokens += min(item.Input, largest-output.Usage.InputTokens)
	output.Usage.OutputTokens += min(item.Output, largest-output.Usage.OutputTokens)
	output.Usage.CacheReadTokens += min(item.CacheRead, largest-output.Usage.CacheReadTokens)
	output.Usage.CacheCreationTokens += min(item.CacheWrite, largest-output.Usage.CacheCreationTokens)
}
