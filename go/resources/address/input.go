package address

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

// Kind selects the default shipping or billing address.
type Kind string

const (
	Shipping Kind = "shipping"
	Billing  Kind = "billing"
)

func (k Kind) field() string {
	switch k {
	case Shipping:
		return "isDefaultShipping"
	case Billing:
		return "isDefaultBilling"
	}
	return ""
}

// Input identifies supplied fields. A patch can explicitly clear optional fields.
type Input struct {
	Label, RecipientName, Line1, Line2, City, Region, PostalCode, CountryISO, Phone *string
	IsDefaultShipping, IsDefaultBilling                                             *bool
	Clear                                                                           NullFields
}

// NullFields identifies nullable fields to write as SQL NULL in a service patch.
type NullFields struct{ Label, Line2, Region, Phone bool }

type stringField struct {
	name     string
	value    **string
	max      int
	required bool
	clear    bool
}

func (p *Input) strings() []stringField {
	return []stringField{
		{"label", &p.Label, 100, false, p.Clear.Label}, {"recipientName", &p.RecipientName, 255, true, false},
		{"line1", &p.Line1, 255, true, false}, {"line2", &p.Line2, 255, false, p.Clear.Line2}, {"city", &p.City, 255, true, false},
		{"region", &p.Region, 255, false, p.Clear.Region}, {"postalCode", &p.PostalCode, 32, true, false},
		{"countryIso", &p.CountryISO, 2, true, false}, {"phone", &p.Phone, 64, false, p.Clear.Phone},
	}
}

type boolField struct {
	name  string
	value **bool
}

func (p *Input) flags() []boolField {
	return []boolField{{Shipping.field(), &p.IsDefaultShipping}, {Billing.field(), &p.IsDefaultBilling}}
}

// Parse reads an address request, ignoring fields outside the public schema.
func Parse(body map[string]json.RawMessage, create bool) (Input, []string) {
	var input Input
	var issues []string
	for _, field := range input.strings() {
		data, present := body[field.name]
		if !present && (!create || !field.required) {
			continue
		}
		lower := 1
		if field.name == "countryIso" {
			lower = 2
		}
		value, fieldIssues := resourcewire.ReadStringField(field.name, data, lower, field.max)
		issues = append(issues, fieldIssues...)
		if field.name == "countryIso" && value != nil && !countryCode(*value) {
			issues = append(issues, "countryIso: Invalid string: must match pattern /^[A-Za-z]{2}$/")
		}
		*field.value = value
	}
	for _, field := range input.flags() {
		if data, present := body[field.name]; present {
			if json.Unmarshal(data, field.value) != nil || *field.value == nil {
				issues = append(issues, field.name+": Invalid input: expected boolean, received "+resourcewire.JSONType(data))
			}
		}
	}
	if len(issues) != 0 {
		return Input{}, issues
	}
	return input, nil
}

func (p Input) values(create bool) (database.Record, []string) {
	var issues []string
	values := make(database.Record)
	for _, field := range p.strings() {
		value := *field.value
		if field.clear {
			if value != nil {
				issues = append(issues, field.name+": Supply a value or clear the field")
			} else {
				values[field.name] = nil
			}
			continue
		}
		if value == nil {
			if create && field.required {
				issues = append(issues, field.name+": Required")
			}
			continue
		}
		if field.name == "countryIso" {
			if !countryCode(*value) {
				issues = append(issues, "countryIso: Expected a two-letter country code")
			} else {
				values[field.name] = strings.ToUpper(*value)
			}
			continue
		}
		size := utf8.RuneCountInString(*value)
		switch {
		case size == 0:
			issues = append(issues, field.name+": String must contain at least 1 character(s)")
		case size > field.max:
			issues = append(issues, fmt.Sprintf("%s: String must contain at most %d character(s)", field.name, field.max))
		default:
			values[field.name] = *value
		}
	}
	for _, field := range p.flags() {
		if value := *field.value; value != nil {
			values[field.name] = *value
		}
	}
	return values, issues
}

func countryCode(value string) bool {
	if len(value) != 2 {
		return false
	}
	for _, character := range value {
		if !(character >= 'A' && character <= 'Z' || character >= 'a' && character <= 'z') {
			return false
		}
	}
	return true
}
