package app

import (
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func followError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "follow.error."+suffix, message)
}

func followTarget(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	kind, id := chi.URLParam(r, "targetType"), chi.URLParam(r, "targetID")
	if !resourcewire.ReferenceSegment(kind) || !resourcewire.ReferenceSegment(id) {
		followError(w, http.StatusBadRequest, "missingTarget", "Target type and ID are required")
		return "", "", false
	}
	return kind, id, true
}

func (h handlers) followTarget(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id, ok := followTarget(w, r)
	if !ok {
		return
	}
	item, err := h.follows.Follow(r.Context(), viewer.UserID, kind, id)
	if err != nil {
		followError(w, http.StatusInternalServerError, "createFailed", "Failed to follow target")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, item)
}

func (h handlers) unfollowTarget(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id, ok := followTarget(w, r)
	if !ok {
		return
	}
	if err := h.follows.Unfollow(r.Context(), viewer.UserID, kind, id); err != nil {
		followError(w, http.StatusInternalServerError, "deleteFailed", "Failed to unfollow target")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func queryLimitOffset(r *http.Request) (int, int) {
	params := r.URL.Query()
	limit, _ := strconv.Atoi(params.Get("limit"))
	offset, _ := strconv.Atoi(params.Get("offset"))
	return limit, offset
}

func queryDecimalBounds(r *http.Request) (limit, offset int) {
	params := r.URL.Query()
	return validation.QueryDecimalPrefix(params.Get("limit")), validation.QueryDecimalPrefix(params.Get("offset"))
}

func (h handlers) listFollowers(w http.ResponseWriter, r *http.Request) {
	kind, id, ok := followTarget(w, r)
	if !ok {
		return
	}
	limit, offset := queryDecimalBounds(r)
	page, err := h.follows.Followers(r.Context(), kind, id, limit, offset)
	if err != nil {
		followError(w, http.StatusInternalServerError, "listFailed", "Failed to list followers")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, page)
}

func (h handlers) listFollowing(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, offset := queryDecimalBounds(r)
	page, err := h.follows.Following(r.Context(), viewer.UserID, limit, offset)
	if err != nil {
		followError(w, http.StatusInternalServerError, "followingFailed", "Failed to list following")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, page)
}

func (h handlers) checkFollowing(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id, ok := followTarget(w, r)
	if !ok {
		return
	}
	following, err := h.follows.IsFollowing(r.Context(), viewer.UserID, kind, id)
	if err != nil {
		followError(w, http.StatusInternalServerError, "checkFailed", "Failed to check following status")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"following": following})
}
