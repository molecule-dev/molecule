package app

import (
	"net/http"
	"strconv"
	"strings"
	"unicode"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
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

func followListBounds(r *http.Request) (limit, offset int) {
	params := r.URL.Query()
	return followDecimalPrefix(params.Get("limit")), followDecimalPrefix(params.Get("offset"))
}

func followDecimalPrefix(raw string) int {
	text := strings.TrimLeftFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || r == '\ufeff' })
	start := 0
	if strings.HasPrefix(text, "+") || strings.HasPrefix(text, "-") {
		start = 1
	}
	end := start
	for end < len(text) && text[end] >= '0' && text[end] <= '9' {
		end++
	}
	if start == end {
		return 0
	}
	value, _ := strconv.ParseInt(text[:end], 10, strconv.IntSize)
	return int(value)
}

func (h handlers) listFollowers(w http.ResponseWriter, r *http.Request) {
	kind, id, ok := followTarget(w, r)
	if !ok {
		return
	}
	limit, offset := followListBounds(r)
	page, err := h.follows.Followers(r.Context(), kind, id, limit, offset)
	if err != nil {
		followError(w, http.StatusInternalServerError, "listFailed", "Failed to list followers")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, page)
}

func (h handlers) listFollowing(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, offset := followListBounds(r)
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
