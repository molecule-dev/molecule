package property

import (
	"math"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

func (input Input) record(create bool) (database.Record, error) {
	values := make(database.Record)
	for _, field := range []struct {
		key    string
		input  resourcewire.Optional[*string]
		length int
		err    error
	}{
		{"name", input.Name, 255, ErrNameRequired},
		{"addressLine1", input.AddressLine1, 255, ErrAddressRequired},
		{"city", input.City, 120, ErrAddressRequired},
		{"countryCode", input.CountryCode, 2, ErrAddressRequired},
	} {
		if !create && !field.input.Set {
			continue
		}
		if trimmed(field.input.Value) == "" {
			return nil, field.err
		}
		value := *field.input.Value
		if field.key == "countryCode" {
			value = strings.ToUpper(value)
			if len(value) != 2 || value[0] < 'A' || value[0] > 'Z' || value[1] < 'A' || value[1] > 'Z' {
				return nil, ErrInvalidFields
			}
		}
		if !validText(value, field.length) {
			return nil, ErrInvalidFields
		}
		values[field.key] = value
	}
	for _, field := range []struct {
		key    string
		input  resourcewire.Optional[*string]
		length int
	}{
		{"description", input.Description, 0}, {"addressLine2", input.AddressLine2, 255},
		{"region", input.Region, 120}, {"postalCode", input.PostalCode, 32}, {"coverImageUrl", input.CoverImageURL, 0},
	} {
		if field.input.Set {
			if field.input.Value != nil && !validText(*field.input.Value, field.length) {
				return nil, ErrInvalidFields
			}
			values[field.key] = field.input.Value
		}
	}
	if input.CoverImageURL.Value != nil && *input.CoverImageURL.Value != "" && !photoURL(*input.CoverImageURL.Value) {
		return nil, ErrInvalidFields
	}
	if input.Type.Set && (input.Type.Value != nil || !create) {
		switch Type(trimmed(input.Type.Value)) {
		case Apartment, House, Condo, Townhouse, Hotel, Commercial, Land, Other:
			values["type"] = trimmed(input.Type.Value)
		default:
			return nil, ErrInvalidFields
		}
	}
	if input.Status.Set && (input.Status.Value != nil || !create) {
		switch Status(trimmed(input.Status.Value)) {
		case Draft, Active, Inactive, Archived:
			values["status"] = trimmed(input.Status.Value)
		default:
			return nil, ErrInvalidFields
		}
	}
	for _, field := range []struct {
		key   string
		input resourcewire.Optional[*float64]
		bound float64
	}{{"latitude", input.Latitude, 90}, {"longitude", input.Longitude, 180}} {
		if field.input.Set {
			if field.input.Value != nil && !inRange(*field.input.Value, -field.bound, field.bound) {
				return nil, ErrInvalidFields
			}
			values[field.key] = field.input.Value
		}
	}
	return values, nil
}

func inRange(value, min, max float64) bool {
	return !math.IsNaN(value) && value >= min && value <= max
}

func photoURL(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil || !validText(value, 0) || strings.Contains(value, "\\") || parsed.User != nil {
		return false
	}
	if parsed.Scheme == "http" || parsed.Scheme == "https" {
		return parsed.Hostname() != ""
	}
	return parsed.Scheme == "" && parsed.Host == "" && strings.HasPrefix(value, "/") && !strings.HasPrefix(value, "//")
}
