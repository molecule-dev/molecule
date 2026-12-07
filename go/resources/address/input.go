package address

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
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

// Input identifies supplied address fields. Nil fields are omitted on update.
type Input struct {
	Label, RecipientName, Line1, Line2, City, Region, PostalCode, CountryISO, Phone *string
	IsDefaultShipping, IsDefaultBilling                                             *bool
}

type stringField struct {
	name     string
	value    **string
	max      int
	required bool
}

func (p *Input) strings() []stringField {
	return []stringField{
		{"label", &p.Label, 100, false}, {"recipientName", &p.RecipientName, 255, true},
		{"line1", &p.Line1, 255, true}, {"line2", &p.Line2, 255, false}, {"city", &p.City, 255, true},
		{"region", &p.Region, 255, false}, {"postalCode", &p.PostalCode, 32, true},
		{"countryIso", &p.CountryISO, 2, true}, {"phone", &p.Phone, 64, false},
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
		if data, present := body[field.name]; present {
			if json.Unmarshal(data, field.value) != nil || *field.value == nil {
				issues = append(issues, field.name+": Expected string")
			}
		}
	}
	for _, field := range input.flags() {
		if data, present := body[field.name]; present {
			if json.Unmarshal(data, field.value) != nil || *field.value == nil {
				issues = append(issues, field.name+": Expected boolean")
			}
		}
	}
	if len(issues) != 0 {
		return Input{}, issues
	}
	_, issues = input.values(create)
	return input, issues
}

func (p Input) values(create bool) (database.Record, []string) {
	var issues []string
	values := make(database.Record)
	for _, field := range p.strings() {
		value := *field.value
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
		size := len(utf16.Encode([]rune(*value)))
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
