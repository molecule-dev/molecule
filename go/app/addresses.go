package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/address"
)

func addressError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "address.error."+suffix, message)
}

func addressFailure(w http.ResponseWriter, err error, suffix, message string) {
	if errors.Is(err, address.ErrNotFound) {
		addressError(w, http.StatusNotFound, "notFound", "Address not found")
		return
	}
	addressError(w, http.StatusInternalServerError, suffix, message)
}

func addressID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := chi.URLParam(r, "id")
	if id == "" {
		addressError(w, http.StatusBadRequest, "missingId", "Address id is required")
		return "", false
	}
	if !isID(id) {
		addressError(w, http.StatusNotFound, "notFound", "Address not found")
		return "", false
	}
	return id, true
}

func parseAddress(w http.ResponseWriter, r *http.Request, create bool) (address.Input, bool) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return address.Input{}, false
	}
	input, issues := address.Parse(body, create)
	if len(issues) != 0 {
		writeAddressValidation(w, strings.Join(issues, ", "))
		return address.Input{}, false
	}
	return input, true
}

func writeAddressValidation(w http.ResponseWriter, message string) {
	httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{
		ErrorKey: "address.error.validationFailed", Error: message,
	})
}

func (h handlers) createAddress(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := parseAddress(w, r, true)
	if !ok {
		return
	}
	item, err := h.addresses.Create(r.Context(), viewer.UserID, input)
	if err != nil {
		addressFailure(w, err, "createFailed", "Failed to create address")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, item)
}

func (h handlers) listAddresses(w http.ResponseWriter, r *http.Request, viewer identity) {
	items, err := h.addresses.List(r.Context(), viewer.UserID)
	if err != nil {
		addressFailure(w, err, "listFailed", "Failed to list addresses")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"data": items})
}

func (h handlers) readAddress(w http.ResponseWriter, r *http.Request, viewer identity) {
	id, ok := addressID(w, r)
	if !ok {
		return
	}
	item, err := h.addresses.Get(r.Context(), viewer.UserID, id)
	if err != nil {
		addressFailure(w, err, "readFailed", "Failed to read address")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, item)
}

func (h handlers) updateAddress(w http.ResponseWriter, r *http.Request, viewer identity) {
	id, ok := addressID(w, r)
	if !ok {
		return
	}
	input, ok := parseAddress(w, r, false)
	if !ok {
		return
	}
	item, err := h.addresses.Update(r.Context(), viewer.UserID, id, input)
	if err != nil {
		addressFailure(w, err, "updateFailed", "Failed to update address")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, item)
}

func (h handlers) defaultAddress(w http.ResponseWriter, r *http.Request, viewer identity) {
	id, ok := addressID(w, r)
	if !ok {
		return
	}
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var kind address.Kind
	if json.Unmarshal(body["kind"], &kind) != nil || kind != address.Shipping && kind != address.Billing {
		writeAddressValidation(w, `kind: Invalid option: expected one of "shipping"|"billing"`)
		return
	}
	if err := h.addresses.SetDefault(r.Context(), viewer.UserID, id, kind); err != nil {
		addressFailure(w, err, "setDefaultFailed", "Failed to set default address")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h handlers) deleteAddress(w http.ResponseWriter, r *http.Request, viewer identity) {
	id, ok := addressID(w, r)
	if !ok {
		return
	}
	if err := h.addresses.Delete(r.Context(), viewer.UserID, id); err != nil {
		addressFailure(w, err, "deleteFailed", "Failed to delete address")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
