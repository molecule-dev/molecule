// Package slug creates stable URL slugs and checks uniqueness through an injected store.
package slug

import (
	"context"
	"crypto/rand"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"

	"golang.org/x/text/unicode/norm"

	"github.com/molecule-dev/molecule/go/core/database"
)

// Options configures how a slug is shaped.
type Options struct {
	Separator string
	MaxLength int
}

// UniqueOptions also configures the search for an unused slug.
type UniqueOptions struct {
	Options
	MaxNumbered  int
	AlwaysSuffix bool
	Fallback     string
}

var (
	wordBreak = regexp.MustCompile(`[^a-z0-9]+`)
	fold      = strings.NewReplacer("ß", "ss", "æ", "ae", "œ", "oe", "ø", "o", "đ", "d", "ð", "d", "þ", "th", "ł", "l", "ı", "i")
)

func separator(options Options) string {
	if options.Separator == "" {
		return "-"
	}
	return options.Separator
}

// Slugify folds accents and joins lowercase ASCII words. The default limit is
// 80 characters, preferring a word boundary near the truncation point.
func Slugify(text string, options Options) string {
	length := options.MaxLength
	if length == 0 {
		length = 80
	}
	if length < 0 {
		return ""
	}
	joiner := separator(options)
	normalized := strings.Map(func(r rune) rune {
		if unicode.IsMark(r) {
			return -1
		}
		return unicode.ToLower(r)
	}, norm.NFKD.String(text))
	pieces := wordBreak.Split(fold.Replace(normalized), -1)
	words := make([]string, 0, len(pieces))
	for _, piece := range pieces {
		if piece != "" {
			words = append(words, piece)
		}
	}
	result := strings.Join(words, joiner)
	if len(result) > length {
		units := utf16.Encode([]rune(result))
		if len(units) > length {
			cut := units[:length]
			// Keep custom separators valid Unicode at the truncation boundary.
			if last := cut[len(cut)-1]; last >= 0xD800 && last <= 0xDBFF {
				cut = cut[:len(cut)-1]
			}
			result = string(utf16.Decode(cut))
			boundary := strings.LastIndex(result, joiner)
			if boundary >= 0 && len(utf16.Encode([]rune(result[:boundary]))) >= length-length/2 {
				result = result[:boundary]
			}
		}
	}
	return strings.TrimSuffix(result, joiner)
}

// Unique returns an unused slug, checking numbered variations before adding a
// random suffix. Keep a database unique constraint to enforce concurrent use.
func Unique(ctx context.Context, text string, taken func(context.Context, string) (bool, error), options UniqueOptions) (string, error) {
	return unique(ctx, text, taken, options, true)
}

// UniqueSlug applies MaxLength to the base, then appends a collision suffix.
// Use Unique when a storage column limits the final slug's total length.
func UniqueSlug(ctx context.Context, text string, taken func(context.Context, string) (bool, error), options UniqueOptions) (string, error) {
	return unique(ctx, text, taken, options, false)
}

func unique(ctx context.Context, text string, taken func(context.Context, string) (bool, error), options UniqueOptions, boundFinal bool) (string, error) {
	if taken == nil {
		return "", errors.New("slug: a uniqueness lookup is required")
	}
	limit := options.MaxLength
	if limit == 0 {
		limit = 80
	}
	if limit < 1 {
		return "", errors.New("slug: maximum length must be positive")
	}
	base := Slugify(text, options.Options)
	if base == "" {
		base = options.Fallback
	}
	if base == "" {
		base = "item"
	}
	joiner := separator(options.Options)
	baseRunes, separatorRunes := []rune(base), len([]rune(joiner))
	if boundFinal {
		baseRunes = baseRunes[:min(limit, len(baseRunes))]
		base = string(baseRunes)
	}
	candidateWithSuffix := func(value string) string {
		if !boundFinal {
			return base + joiner + value
		}
		tail := []rune(value)
		room := limit - len(tail) - separatorRunes
		if room < 1 {
			return string(tail[:min(len(tail), limit)])
		}
		prefix := strings.TrimSuffix(string(baseRunes[:min(room, len(baseRunes))]), joiner)
		if prefix == "" {
			return value
		}
		return prefix + joiner + value
	}
	probe := func(candidate string) (string, bool, error) {
		if err := ctx.Err(); err != nil {
			return "", false, err
		}
		exists, err := taken(ctx, candidate)
		if err != nil {
			return "", false, err
		}
		return candidate, !exists, nil
	}
	if options.AlwaysSuffix {
		for range 5 {
			if candidate, free, err := probe(candidateWithSuffix(suffix())); free || err != nil {
				return candidate, err
			}
		}
	} else {
		if candidate, free, err := probe(base); free || err != nil {
			return candidate, err
		}
		count := options.MaxNumbered
		if count == 0 {
			count = 20
		}
		for n := 2; n <= count; n++ {
			if candidate, free, err := probe(candidateWithSuffix(strconv.Itoa(n))); free || err != nil {
				return candidate, err
			}
		}
	}
	for range 10 {
		if candidate, free, err := probe(candidateWithSuffix(suffix() + suffix())); free || err != nil {
			return candidate, err
		}
	}
	return "", errors.New("slug: every candidate was taken")
}

func suffix() string { return strings.ToLower(rand.Text()[:6]) }

// UniqueInTable checks the specified column through a provider-neutral data store.
func UniqueInTable(ctx context.Context, store database.DataStore, table, column, text, excludeID string, options UniqueOptions) (string, error) {
	return uniqueInTable(ctx, store, table, column, text, excludeID, options, true)
}

// UniqueSlugInTable applies the TypeScript convention of limiting the base slug.
func UniqueSlugInTable(ctx context.Context, store database.DataStore, table, column, text, excludeID string, options UniqueOptions) (string, error) {
	return uniqueInTable(ctx, store, table, column, text, excludeID, options, false)
}

func uniqueInTable(ctx context.Context, store database.DataStore, table, column, text, excludeID string, options UniqueOptions, boundFinal bool) (string, error) {
	if store == nil {
		return "", errors.New("slug: data store is required")
	}
	return unique(ctx, text, func(ctx context.Context, candidate string) (bool, error) {
		conditions := []database.Condition{{Field: column, Operator: database.Equal, Value: candidate}}
		if excludeID != "" {
			conditions = append(conditions, database.Condition{Field: "id", Operator: database.NotEqual, Value: excludeID})
		}
		row, err := store.FindOne(ctx, table, conditions)
		return row != nil, err
	}, options, boundFinal)
}
