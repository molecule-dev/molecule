package httpmiddleware

import (
	"errors"
	"reflect"
)

// TaggedError carries the status and public JSON for an explicitly classified error.
type TaggedError struct {
	Status int
	Body   ErrorBody
}

// ClassifyTaggedError requires both a valid HTTP error status and a public key.
// Unclassified errors can safely use the caller's opaque response.
func ClassifyTaggedError(err error) (TaggedError, bool) {
	var tagged interface {
		error
		StatusCode() int
		ErrorKey() string
	}
	if !errors.As(err, &tagged) {
		return TaggedError{}, false
	}
	value := reflect.ValueOf(tagged)
	if value.Kind() == reflect.Pointer && value.IsNil() {
		return TaggedError{}, false
	}
	status, key := tagged.StatusCode(), tagged.ErrorKey()
	if status < 400 || status > 599 || key == "" {
		return TaggedError{}, false
	}
	return TaggedError{Status: status, Body: ErrorBody{Error: tagged.Error(), ErrorKey: key}}, true
}
