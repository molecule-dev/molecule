package wikipage

import (
	"encoding/json"
	"math"
	"net/url"
	"strconv"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/utilities/slug"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// Slugify creates a URL-safe wiki slug within the resource's length limit.
func Slugify(value string) string { return slug.Slugify(value, slug.Options{MaxLength: 120}) }

// ValidSlug reports whether the supplied slug can be stored as a wiki route identifier.
func ValidSlug(value string) bool { return len(value) <= 120 && validSlug.MatchString(value) }

// DecodeCreate validates the canonical creation body and strips unrelated keys.
func DecodeCreate(raw json.RawMessage) (Create, []validation.Issue) {
	fields, issues := decodeFields(raw)
	if len(issues) != 0 {
		return Create{}, issues
	}
	space, issues := readText(fields["space_id"], "space_id", textOptions{required: true, format: "uuid"}, issues)
	patch, issues := decodePatch(fields, true, issues)
	if len(issues) != 0 {
		return Create{}, issues
	}
	return Create{SpaceID: *space, ParentID: patch.Parent.ID, Slug: patch.Slug, Title: *patch.Title,
		Body: orZero(patch.Body), Position: orZero(patch.Position), IsPublished: orZero(patch.IsPublished)}, nil
}

// DecodeUpdate validates only the fields present in an update body.
func DecodeUpdate(raw json.RawMessage) (Update, []validation.Issue) {
	fields, issues := decodeFields(raw)
	if len(issues) != 0 {
		return Update{}, issues
	}
	return decodePatch(fields, false, nil)
}

// DecodeQuery validates the query used when listing pages within a wiki space.
func DecodeQuery(values url.Values) (string, Query, []validation.Issue) {
	space, issues := readText(queryValue(values["space_id"]), "space_id", textOptions{format: "uuid"}, nil)
	parent, issues := readText(queryValue(values["parent_id"]), "parent_id", textOptions{format: "uuid"}, issues)
	query := Query{Parent: Parent{Set: values.Has("parent_id"), ID: parent}}
	if entries, found := values["is_published"]; found {
		// JavaScript Boolean coercion treats every nonempty string and every array as true.
		published := len(entries) > 1 || values.Get("is_published") != ""
		query.IsPublished = &published
	}
	_, issues = readText(queryValue(values["q"]), "q", textOptions{min: 1, max: 200}, issues)
	return orZero(space), query, issues
}

func decodeFields(raw json.RawMessage) (map[string]json.RawMessage, []validation.Issue) {
	var fields map[string]json.RawMessage
	kind := validation.JSONType(raw)
	if kind != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{typeIssue("", "object", kind)}
	}
	return fields, nil
}

func decodePatch(fields map[string]json.RawMessage, creating bool, issues []validation.Issue) (Update, []validation.Issue) {
	var patch Update
	if raw, found := fields["parent_id"]; found {
		patch.Parent.Set = true
		if validation.JSONType(raw) != "null" {
			patch.Parent.ID, issues = readText(raw, "parent_id", textOptions{format: "uuid"}, issues)
		}
	}
	patch.Slug, issues = readText(fields["slug"], "slug", textOptions{min: 1, max: 120, format: "slug"}, issues)
	patch.Title, issues = readText(fields["title"], "title", textOptions{required: creating, min: 1, max: 255}, issues)
	patch.Body, issues = readText(fields["body"], "body", textOptions{max: 500_000}, issues)
	if raw, found := fields["position"]; found {
		if kind := validation.JSONType(raw); kind != "number" {
			issues = append(issues, typeIssue("position", "number", kind))
		} else {
			value, _ := strconv.ParseFloat(string(raw), 64)
			position, failures := validation.BoundedInteger("position", value, validation.IntegerBounds{Min: math.MinInt})
			patch.Position = &position
			issues = append(issues, failures...)
		}
	}
	if raw, found := fields["is_published"]; found {
		if kind := validation.JSONType(raw); kind != "boolean" {
			issues = append(issues, typeIssue("is_published", "boolean", kind))
		} else {
			published := string(raw) == "true"
			patch.IsPublished = &published
		}
	}
	return patch, issues
}

type textOptions struct {
	required bool
	min, max int
	format   string
}

func readText(raw json.RawMessage, field string, options textOptions, issues []validation.Issue) (*string, []validation.Issue) {
	if len(raw) == 0 && !options.required {
		return nil, issues
	}
	var value string
	kind := validation.JSONType(raw)
	if kind != "string" || json.Unmarshal(raw, &value) != nil {
		return nil, append(issues, typeIssue(field, "string", kind))
	}
	length := utf8.RuneCountInString(value)
	if length < options.min {
		issues = append(issues, validation.Issue{Field: field, Code: "too_small", Message: "Too small: expected string to have >=" + strconv.Itoa(options.min) + " characters"})
	}
	if options.max > 0 && length > options.max {
		issues = append(issues, validation.Issue{Field: field, Code: "too_big", Message: "Too big: expected string to have <=" + strconv.Itoa(options.max) + " characters"})
	}
	switch options.format {
	case "uuid":
		if !validation.IsRFC9562UUID(value) {
			issues = append(issues, validation.Issue{Field: field, Code: "invalid_format", Message: "Invalid UUID"})
		}
	case "slug":
		if !validSlug.MatchString(value) {
			issues = append(issues, validation.Issue{Field: field, Code: "invalid_format", Message: "Invalid string: must match pattern /" + validSlug.String() + "/"})
		}
	}
	return &value, issues
}

func queryValue(entries []string) json.RawMessage {
	switch len(entries) {
	case 0:
		return nil
	case 1:
		value, _ := json.Marshal(entries[0])
		return value
	default:
		return json.RawMessage(`[]`)
	}
}

func typeIssue(field, expected, found string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + found}
}

func orZero[T any](value *T) T {
	if value != nil {
		return *value
	}
	var zero T
	return zero
}
