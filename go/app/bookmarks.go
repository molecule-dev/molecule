package app

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/bookmark"
)

func bookmarkError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "bookmark.error."+suffix, message)
}

func (h handlers) createBookmark(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body struct {
		ResourceType string          `json:"resourceType"`
		ResourceID   string          `json:"resourceId"`
		Folder       json.RawMessage `json:"folder"`
	}
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	if !bookmark.ValidSegment(body.ResourceType) || !bookmark.ValidSegment(body.ResourceID) {
		bookmarkError(w, http.StatusBadRequest, "validationFailed", "Invalid resource type or ID.")
		return
	}
	var folder *string
	if len(body.Folder) > 0 {
		if err := json.Unmarshal(body.Folder, &folder); err != nil || folder == nil || !bookmark.ValidSegment(*folder) {
			bookmarkError(w, http.StatusBadRequest, "validationFailed", "Invalid folder.")
			return
		}
	}
	item, err := h.bookmarks.Add(r.Context(), viewer.UserID, body.ResourceType, body.ResourceID, folder)
	if err != nil {
		bookmarkError(w, http.StatusInternalServerError, "createFailed", "Failed to add bookmark")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, item)
}

func (h handlers) listBookmarks(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	limit, _ := strconv.Atoi(params.Get("limit"))
	if limit == 0 {
		limit = 20
	}
	offset, _ := strconv.Atoi(params.Get("offset"))
	page, err := h.bookmarks.List(r.Context(), viewer.UserID, bookmark.Query{
		ResourceType: params.Get("resourceType"), Folder: params.Get("folder"), Limit: max(1, min(100, limit)), Offset: offset,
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
	kind, id := chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId")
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
	kind, id := chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId")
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
