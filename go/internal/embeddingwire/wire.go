// Package embeddingwire implements common validation and bounded retry policy.
package embeddingwire

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

// BaseURL accepts authenticated cloud endpoints and explicit private development gateways.
func BaseURL(raw string) (string, error) {
	base, err := hostedwire.BaseURL(raw)
	switch err {
	case hostedwire.ErrEndpoint:
		return "", errors.New("embeddings: invalid provider URL")
	case hostedwire.ErrHTTPS:
		return "", errors.New("embeddings: provider URL requires HTTPS outside a private network")
	default:
		return base, err
	}
}

// Vectors enforces one nonempty, consistently dimensioned vector per input.
func Vectors(vectors [][]float64, count, dimensions int) error {
	if len(vectors) != count {
		return errors.New("embeddings: upstream returned an unexpected number of vectors")
	}
	for _, vector := range vectors {
		if dimensions == 0 {
			dimensions = len(vector)
		}
		if dimensions == 0 || len(vector) != dimensions {
			return errors.New("embeddings: upstream returned incorrect vector dimensions")
		}
	}
	return nil
}

// Post retries only documented HTTP statuses and respects request cancellation.
func Post[T any](ctx context.Context, client httpclient.Client, request httpclient.Request, retryable ...int) (T, error) {
	value, _, err := PostResponse[T](ctx, client, request, retryable...)
	return value, err
}

// PostResponse also returns the final response for provider-specific error classification.
func PostResponse[T any](ctx context.Context, client httpclient.Client, request httpclient.Request, retryable ...int) (T, httpclient.Response, error) {
	for attempt := 0; ; attempt++ {
		value, response, err := httpclient.JSON[T](ctx, client, request)
		if err == nil && (response.Status < 200 || response.Status >= 300) {
			err = &httpclient.Error{Code: "UPSTREAM_STATUS", Status: response.Status}
		}
		if err == nil || attempt == 3 || !slices.Contains(retryable, response.Status) {
			return value, response, err
		}
		delay := time.Second << attempt
		if raw := response.Header.Get("Retry-After"); raw != "" {
			if seconds, parseErr := strconv.ParseUint(raw, 10, 64); parseErr == nil {
				delay = time.Duration(min(seconds, 60)) * time.Second
			}
		}
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			var zero T
			return zero, httpclient.Response{}, ctx.Err()
		}
	}
}
