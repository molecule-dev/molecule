package pi

import (
	"encoding/json"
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
		StopReason string `json:"stopReason"`
		Usage      *usage `json:"usage"`
		Content    []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"message"`
	Compaction struct {
		Usage *usage `json:"usage"`
	} `json:"result"`
}

func summarize(stdout string) agentruntime.Summary {
	var result agentruntime.Summary
	if len(stdout) > 2<<20 {
		return result
	}
	var session, settled, retryFailed bool
	var stopReason string
	records := 0
	for line := range strings.SplitSeq(stdout, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		records++
		var message event
		if json.Unmarshal([]byte(line), &message) != nil {
			continue
		}
		switch message.Kind {
		case "session":
			session = records == 1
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
			var text []string
			for _, part := range message.Message.Content {
				if part.Type == "text" && part.Text != "" {
					text = append(text, part.Text)
				}
			}
			result.Text = strings.Join(text, "\n\n")
		}
	}
	result.Complete = session && settled && !retryFailed && stopReason == "stop"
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
