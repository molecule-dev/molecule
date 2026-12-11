package opencompat

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const maxVendorErrorBody = 16 << 10

var (
	vendorContextLimit  = regexp.MustCompile(`(?i)prompt is too long|too many tokens|token.*limit|context.*length`)
	alibabaContextLimit = regexp.MustCompile(`(?i)prompt is too long|too many tokens|token.*limit|context.*length|Range of input|InvalidParameter`)
)

func disambiguatesBadRequest(provider string) bool {
	return provider == "minimax" || provider == "alibaba" || provider == "moonshot"
}

func emitVendorBadRequest(ctx context.Context, provider string, input ai.Chat, body []byte, emit ai.Emit) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	input.ReportHTTPRejection(http.StatusBadRequest)
	message := "AI request was invalid — check the model and request parameters."
	if len(body) <= maxVendorErrorBody {
		var response struct{ Error struct{ Message string } }
		var detail string
		if err := json.Unmarshal(body, &response); err == nil {
			detail = response.Error.Message
		} else if len(body) < 200 {
			detail = string(body)
		}
		if provider == "alibaba" {
			if alibabaContextLimit.MatchString(detail) {
				message = "Input too long for model context window."
			}
		} else if vendorContextLimit.MatchString(detail) {
			message = "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
		}
	}
	return emit(ai.Event{Type: "error", Message: message, ErrorKey: "ai.error.apiError"})
}
