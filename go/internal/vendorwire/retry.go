package vendorwire

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
)

// DoWithRetry can retry a buffered, replayable request after confirmed refusals.
func (t Transport) DoWithRetry(ctx context.Context, request httpclient.Request, statuses ...int) (httpclient.Response, error) {
	var response httpclient.Response
	err := retryRefusals(ctx, statuses, func() (int, http.Header, error) {
		var err error
		response, err = t.Do(ctx, request)
		return response.Status, response.Header, err
	})
	return response, err
}

// OpenWithRetry retries response headers before exposing a successful stream.
// After headers succeed, the caller owns the reader and no request is replayed.
func (t Transport) OpenWithRetry(ctx context.Context, request httpclient.Request, statuses ...int) (httpclient.StreamResponse, error) {
	var response httpclient.StreamResponse
	err := retryRefusals(ctx, statuses, func() (int, http.Header, error) {
		var err error
		response, err = t.Open(ctx, request)
		return response.Status, response.Header, err
	})
	if err != nil {
		response.Body = nil
	}
	return response, err
}

func retryRefusals(ctx context.Context, statuses []int, send func() (int, http.Header, error)) error {
	const maxRetries = 3
	for attempt := 0; ; attempt++ {
		status, headers, err := send()
		if err == nil || attempt == maxRetries || !slices.Contains(statuses, status) {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		timer := time.NewTimer(retryDelay(attempt, headers))
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
	}
}

func retryDelay(attempt int, headers http.Header) time.Duration {
	if hint := RetryAfter(headers.Get("Retry-After"), time.Now()); hint != nil {
		return min(*hint, time.Minute)
	}
	return min(time.Second<<attempt, 30*time.Second)
}
