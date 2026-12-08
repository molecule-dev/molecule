package app

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/bookmark"
)

func bookmarkError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "bookmark.error."+suffix, message)
}

func (h handlers) createBookmark(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	input, issues := bookmark.Parse(body)
	if len(issues) != 0 {
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{
			ErrorKey: "bookmark.error.validationFailed", Error: strings.Join(issues, ", "),
		})
		return
	}
	item, err := h.bookmarks.Add(r.Context(), viewer.UserID, input.ResourceType, input.ResourceID, input.Folder)
	if err != nil {
		bookmarkError(w, http.StatusInternalServerError, "createFailed", "Failed to add bookmark")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, item)
}

func (h handlers) listBookmarks(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	limit, _ := decimalPrefix(params.Get("limit"))
	if limit == 0 {
		limit = 20
	}
	offset, _ := decimalPrefix(params.Get("offset"))
	maxOffset := int64(^uint(0) >> 1)
	page, err := h.bookmarks.List(r.Context(), viewer.UserID, bookmark.Query{
		ResourceType: params.Get("resourceType"), Folder: params.Get("folder"),
		Limit: int(max(1, min(500, limit))), Offset: int(max(-maxOffset, min(maxOffset, offset))),
	})
	if err != nil {
		bookmarkError(w, http.StatusInternalServerError, "listFailed", "Failed to list bookmarks")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, page)
}

func (h handlers) bookmarkFolders(w http.ResponseWriter, r *http.Request, viewer identity) {
	folders, err := h.bookmarks.Folders(r.Context(), viewer.UserID)
	if err != nil {
		bookmarkError(w, http.StatusInternalServerError, "foldersFailed", "Failed to list bookmark folders")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"folders": folders})
}

func (h handlers) checkBookmark(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id := bookmarkReference(r)
	if kind == "" || id == "" {
		bookmarkError(w, http.StatusBadRequest, "missingResource", "Resource type and ID are required")
		return
	}
	exists, err := h.bookmarks.Has(r.Context(), viewer.UserID, kind, id)
	if err != nil {
		bookmarkError(w, http.StatusInternalServerError, "checkFailed", "Failed to check bookmark")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"bookmarked": exists})
}

func (h handlers) deleteBookmark(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id := bookmarkReference(r)
	if kind == "" || id == "" {
		bookmarkError(w, http.StatusBadRequest, "missingResource", "Resource type and ID are required")
		return
	}
	if err := h.bookmarks.Remove(r.Context(), viewer.UserID, kind, id); err != nil {
		bookmarkError(w, http.StatusInternalServerError, "deleteFailed", "Failed to remove bookmark")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func bookmarkReference(r *http.Request) (kind, id string) {
	kind, id = chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId")
	if r.URL.RawPath != "" {
		kind, _ = url.PathUnescape(kind)
		id, _ = url.PathUnescape(id)
	}
	return kind, id
}
