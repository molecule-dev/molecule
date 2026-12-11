package hls

import (
	"errors"
	"path/filepath"
	"regexp"
)

var pathComponent = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

// ValidatePathComponent accepts a single path component suitable for a stream or variant name.
func ValidatePathComponent(part string) error {
	if part == "." || part == ".." || !pathComponent.MatchString(part) {
		return ErrSegment
	}
	return nil
}

// ValidateSegmentIndex accepts a nonnegative disk segment number.
func ValidateSegmentIndex(index int) error {
	if index < 0 {
		return ErrSegment
	}
	return nil
}

// ResolveWithinBase resolves a path lexically beneath base. Use os.Root when opening it.
func ResolveWithinBase(base string, parts ...string) (string, error) {
	base, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	target := base
	for _, part := range parts {
		if filepath.IsAbs(part) {
			target = filepath.Clean(part)
		} else {
			target = filepath.Join(target, part)
		}
	}
	relative, err := filepath.Rel(base, target)
	if err != nil || !filepath.IsLocal(relative) {
		return "", errors.New("hls: path must stay inside the provider base directory")
	}
	return target, nil
}
