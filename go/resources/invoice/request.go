package invoice

import (
	"encoding/json"
	"math"
	"strconv"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type invoiceFields map[string]json.RawMessage

func DecodeCreate(raw json.RawMessage) (CreateInput, []validation.Issue) {
	fields, issues := invoiceObject(raw, "")
	if len(issues) != 0 {
		return CreateInput{}, issues
	}
	client, issues := validation.StringField(fields["client_id"], "client_id", 1, 255)
	items, itemIssues := lineItems(fields["items"], true)
	options, optionIssues := invoiceOptions(fields)
	result := CreateInput{Items: items, DueDate: options.DueDate, Notes: options.Notes, TaxRate: options.TaxRate, Currency: options.Currency}
	if client != nil {
		result.ClientID = *client
	}
	return result, append(append(issues, itemIssues...), optionIssues...)
}

func DecodeUpdate(raw json.RawMessage) (UpdateInput, []validation.Issue) {
	fields, issues := invoiceObject(raw, "")
	if len(issues) != 0 {
		return UpdateInput{}, issues
	}
	items, itemIssues := lineItems(fields["items"], false)
	result, optionIssues := invoiceOptions(fields)
	issues = append(itemIssues, optionIssues...)
	if fields["items"] != nil {
		result.Items = &items
	}
	if rawStatus := fields["status"]; rawStatus != nil {
		var status Status
		if json.Unmarshal(rawStatus, &status) != nil || !status.valid() {
			issues = append(issues, validation.Issue{Field: "status", Code: "invalid_value",
				Message: `Invalid option: expected one of "draft"|"sent"|"partial"|"paid"|"overdue"|"void"`})
		} else {
			result.Status = &status
		}
	}
	return result, issues
}

func DecodePayment(raw json.RawMessage) (float64, []validation.Issue) {
	fields, issues := invoiceObject(raw, "")
	if len(issues) != 0 {
		return 0, issues
	}
	return invoiceNumber(fields["amount"], "amount", maxAmount, true)
}

func invoiceObject(raw json.RawMessage, field string) (invoiceFields, []validation.Issue) {
	var fields invoiceFields
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{invoiceType(field, "object", validation.JSONType(raw))}
	}
	return fields, nil
}

func invoiceOptions(fields invoiceFields) (UpdateInput, []validation.Issue) {
	due, issues := optionalInvoiceString(fields["due_date"], "due_date", 0, -1)
	notes, noteIssues := optionalInvoiceString(fields["notes"], "notes", 0, -1)
	issues = append(issues, noteIssues...)
	result := UpdateInput{DueDate: due, Notes: notes}
	if fields["tax_rate"] != nil {
		tax, taxIssues := invoiceNumber(fields["tax_rate"], "tax_rate", 100, false)
		result.TaxRate = &tax
		issues = append(issues, taxIssues...)
	}
	currency, currencyIssues := optionalInvoiceString(fields["currency"], "currency", 3, 8)
	result.Currency = currency
	return result, append(issues, currencyIssues...)
}

func optionalInvoiceString(raw json.RawMessage, field string, minimum, maximum int) (*string, []validation.Issue) {
	if raw == nil {
		return nil, nil
	}
	return validation.StringField(raw, field, minimum, maximum)
}

func lineItems(raw json.RawMessage, required bool) ([]LineItem, []validation.Issue) {
	if raw == nil && !required {
		return nil, nil
	}
	var values []json.RawMessage
	if validation.JSONType(raw) != "array" || json.Unmarshal(raw, &values) != nil {
		return nil, []validation.Issue{invoiceType("items", "array", validation.JSONType(raw))}
	}
	if required && len(values) == 0 {
		return nil, []validation.Issue{{Field: "items", Code: "too_small", Message: "Too small: expected array to have >=1 items"}}
	}
	var issues []validation.Issue
	items := make([]LineItem, len(values))
	for i, value := range values {
		prefix := "items." + strconv.Itoa(i)
		fields, objectIssues := invoiceObject(value, prefix)
		if len(objectIssues) != 0 {
			issues = append(issues, objectIssues...)
			continue
		}
		description, textIssues := validation.StringField(fields["description"], prefix+".description", 1, -1)
		quantity, quantityIssues := invoiceNumber(fields["quantity"], prefix+".quantity", maxAmount, true)
		price, priceIssues := invoiceNumber(fields["unit_price"], prefix+".unit_price", maxAmount, false)
		issues = append(append(append(issues, textIssues...), quantityIssues...), priceIssues...)
		if description != nil {
			items[i] = LineItem{*description, quantity, price}
		}
	}
	return items, issues
}

func invoiceNumber(raw json.RawMessage, field string, maximum float64, positive bool) (float64, []validation.Issue) {
	kind := validation.JSONType(raw)
	if kind != "number" {
		return 0, []validation.Issue{invoiceType(field, "number", kind)}
	}
	value := validation.QueryNumber(string(raw))
	switch {
	case math.IsInf(value, 1):
		return 0, []validation.Issue{invoiceType(field, "number", "Infinity")}
	case math.IsInf(value, -1):
		return 0, []validation.Issue{invoiceType(field, "number", "-Infinity")}
	case math.IsNaN(value):
		return 0, []validation.Issue{invoiceType(field, "number", "NaN")}
	}
	if value < 0 || positive && value == 0 {
		boundary := ">=0"
		if positive {
			boundary = ">0"
		}
		return 0, []validation.Issue{{Field: field, Code: "too_small", Message: "Too small: expected number to be " + boundary}}
	}
	if value > maximum {
		return 0, []validation.Issue{{Field: field, Code: "too_big", Message: "Too big: expected number to be <=" + strconv.FormatFloat(maximum, 'f', -1, 64)}}
	}
	return value, nil
}

func invoiceType(field, expected, received string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + received}
}
