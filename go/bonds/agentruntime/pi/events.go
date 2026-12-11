package pi

import (
	"encoding/json"
	"fmt"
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

// RunSummary captures the full parsed outcome of a Pi `--mode json` JSONL stream.
type RunSummary struct {
	Complete         bool
	Cancelled        bool
	Settled          bool
	SawSessionHeader bool
	AnsweredBy       string
	LastStopReason   string
	LastErrorMessage string
	RetryFailure     string
	Unparsed         int
	Usage            *agentrun.Usage
	Text             string
	Lines            []string
}

type event struct {
	Kind         string         `json:"type"`
	Success      *bool          `json:"success"`
	FinalError   string         `json:"finalError"`
	Attempt      int            `json:"attempt"`
	MaxAttempts  int            `json:"maxAttempts"`
	ErrorMessage string         `json:"errorMessage"`
	Reason       string         `json:"reason"`
	ToolName     string         `json:"toolName"`
	IsError      bool           `json:"isError"`
	Args         map[string]any `json:"args"`
	Message      struct {
		Role         string `json:"role"`
		Provider     string `json:"provider"`
		Model        string `json:"model"`
		StopReason   string `json:"stopReason"`
		ErrorMessage string `json:"errorMessage"`
		Usage        *usage `json:"usage"`
		Content      []struct {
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

func toolDetail(args map[string]any) string {
	for _, key := range []string{"path", "file_path", "command", "pattern"} {
		if raw, ok := args[key]; ok {
			if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
				s = strings.TrimSpace(s)
				if len(s) > 120 {
					s = s[:120]
				}
				return s
			}
		}
	}
	return ""
}

// SummarizeEvents parses Pi's JSONL event stream into usage, log lines, and completion status.
func SummarizeEvents(stdout, expectedModel string) RunSummary {
	var out RunSummary
	if len(stdout) > 2<<20 {
		return out
	}
	var retryFailed, wrongModel bool
	records := 0
	for line := range jsonlRecords(stdout) {
		records++
		var message event
		if json.Unmarshal([]byte(line), &message) != nil {
			out.Unparsed++
			continue
		}
		switch message.Kind {
		case "session":
			if records == 1 {
				out.SawSessionHeader = true
			}
		case "agent_settled":
			out.Settled = true
		case "tool_execution_start":
			if message.ToolName != "" {
				if detail := toolDetail(message.Args); detail != "" {
					out.Lines = append(out.Lines, fmt.Sprintf("[pi] %s %s", message.ToolName, detail))
				} else {
					out.Lines = append(out.Lines, fmt.Sprintf("[pi] %s", message.ToolName))
				}
			}
		case "tool_execution_end":
			if message.IsError && message.ToolName != "" {
				out.Lines = append(out.Lines, fmt.Sprintf("[pi] %s failed", message.ToolName))
			}
		case "auto_retry_start":
			if message.Attempt > 0 {
				out.Lines = append(out.Lines, fmt.Sprintf("[pi] retry %d/%d: %s", message.Attempt, message.MaxAttempts, strings.TrimSpace(message.ErrorMessage)))
			}
		case "auto_retry_end":
			if message.Success != nil {
				retryFailed = !*message.Success
				if retryFailed {
					out.RetryFailure = strings.TrimSpace(message.FinalError)
					if out.RetryFailure == "" {
						out.RetryFailure = "retries exhausted"
					}
					out.Lines = append(out.Lines, "[pi] retries exhausted: "+out.RetryFailure)
				}
			}
		case "compaction_end":
			addUsage(&out.Usage, message.Compaction.Usage)
			if message.Reason != "" {
				out.Lines = append(out.Lines, fmt.Sprintf("[pi] context compacted (%s)", message.Reason))
			} else {
				out.Lines = append(out.Lines, "[pi] context compacted")
			}
		case "message_end":
			if message.Message.Role != "assistant" {
				continue
			}
			addUsage(&out.Usage, message.Message.Usage)
			out.LastStopReason = message.Message.StopReason
			if message.Message.ErrorMessage != "" {
				out.LastErrorMessage = message.Message.ErrorMessage
			}
			if message.Message.Provider != "" && message.Message.Model != "" {
				answered := message.Message.Provider + "/" + message.Message.Model
				out.AnsweredBy = answered
				if expectedModel != "" && answered != expectedModel {
					wrongModel = true
					out.Lines = append(out.Lines, fmt.Sprintf("[pi] model %s answered, not the requested %s", answered, expectedModel))
				}
			}
			if out.LastStopReason == "error" || out.LastStopReason == "aborted" {
				msg := strings.TrimSpace(message.Message.ErrorMessage)
				if msg != "" {
					out.Lines = append(out.Lines, fmt.Sprintf("[pi] assistant %s: %s", out.LastStopReason, msg))
				} else {
					out.Lines = append(out.Lines, fmt.Sprintf("[pi] assistant %s", out.LastStopReason))
				}
			}
			var text []string
			for _, part := range message.Message.Content {
				var value *string
				if part.Type == "text" && json.Unmarshal(part.Text, &value) == nil && value != nil {
					text = append(text, *value)
				}
			}
			out.Text = strings.Join(text, "\n\n")
		}
	}
	if !out.Settled {
		out.Lines = append(out.Lines, "[pi] stream ended before agent_settled")
	}
	out.Complete = out.SawSessionHeader && out.Settled && !retryFailed && !wrongModel && out.LastStopReason == "stop"
	out.Cancelled = out.SawSessionHeader && out.Settled && !wrongModel && out.LastStopReason == "aborted"
	return out
}

func summarize(stdout, expectedModel string) agentruntime.Summary {
	s := SummarizeEvents(stdout, expectedModel)
	return agentruntime.Summary{
		Complete:  s.Complete,
		Cancelled: s.Cancelled,
		Usage:     s.Usage,
		Text:      s.Text,
		Lines:     s.Lines,
	}
}

func addUsage(dst **agentrun.Usage, item *usage) {
	if item == nil || item.Input < 0 || item.Output < 0 || item.CacheRead < 0 || item.CacheWrite < 0 {
		return
	}
	if *dst == nil {
		*dst = &agentrun.Usage{}
	}
	const largest = int64(1<<63 - 1)
	(*dst).InputTokens += min(item.Input, largest-(*dst).InputTokens)
	(*dst).OutputTokens += min(item.Output, largest-(*dst).OutputTokens)
	(*dst).CacheReadTokens += min(item.CacheRead, largest-(*dst).CacheReadTokens)
	(*dst).CacheCreationTokens += min(item.CacheWrite, largest-(*dst).CacheCreationTokens)
}
