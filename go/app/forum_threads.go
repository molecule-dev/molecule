package app

import (
	"errors"
	"net/http"
	"regexp"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	validationmiddleware "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/forumthread"
)

var forumPathPattern = regexp.MustCompile(`^(/[A-Za-z0-9_-]+)+$`)

var forumThreadSchema = []string{
	`CREATE TABLE IF NOT EXISTS "forum_threads" (
		"id" UUID PRIMARY KEY NOT NULL, "author_id" UUID NOT NULL, "category_id" UUID, "title" VARCHAR(255) NOT NULL,
		"body" TEXT NOT NULL, "slug" VARCHAR(120) NOT NULL,
		"status" VARCHAR(20) NOT NULL DEFAULT 'open' CHECK ("status" IN ('open','closed','locked','archived')),
		"is_pinned" BOOLEAN NOT NULL DEFAULT FALSE, "vote_score" INTEGER NOT NULL DEFAULT 0,
		"reply_count" INTEGER NOT NULL DEFAULT 0 CHECK ("reply_count" >= 0), "view_count" INTEGER NOT NULL DEFAULT 0 CHECK ("view_count" >= 0),
		"last_activity_at" TIMESTAMPTZ NOT NULL, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "forum_threads_author_id_index" ON "forum_threads" ("author_id")`,
	`CREATE INDEX IF NOT EXISTS "forum_threads_category_id_index" ON "forum_threads" ("category_id")`,
	`CREATE INDEX IF NOT EXISTS "forum_threads_status_index" ON "forum_threads" ("status")`,
	`CREATE INDEX IF NOT EXISTS "forum_threads_last_activity_index" ON "forum_threads" ("last_activity_at" DESC)`,
	`CREATE INDEX IF NOT EXISTS "forum_threads_vote_score_index" ON "forum_threads" ("vote_score" DESC)`,
	`CREATE TABLE IF NOT EXISTS "forum_replies" (
		"id" UUID PRIMARY KEY NOT NULL, "thread_id" UUID NOT NULL REFERENCES "forum_threads" ("id") ON DELETE CASCADE,
		"parent_reply_id" UUID REFERENCES "forum_replies" ("id") ON DELETE CASCADE,
		"author_id" UUID NOT NULL, "body" TEXT NOT NULL, "vote_score" INTEGER NOT NULL DEFAULT 0,
		"is_deleted" BOOLEAN NOT NULL DEFAULT FALSE, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "forum_replies_thread_created_index" ON "forum_replies" ("thread_id", "created_at")`,
	`CREATE INDEX IF NOT EXISTS "forum_replies_parent_reply_id_index" ON "forum_replies" ("parent_reply_id")`,
	`CREATE TABLE IF NOT EXISTS "forum_votes" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "target_type" VARCHAR(20) NOT NULL CHECK ("target_type" IN ('thread','reply')),
		"target_id" UUID NOT NULL, "value" SMALLINT NOT NULL CHECK ("value" IN (-1,1)), "created_at" TIMESTAMPTZ NOT NULL,
		UNIQUE ("user_id", "target_type", "target_id")
	)`,
	`CREATE INDEX IF NOT EXISTS "forum_votes_target_index" ON "forum_votes" ("target_type", "target_id")`,
}

func forumThreadPath(configured string, privateThreads bool) (string, error) {
	if configured == "" {
		if privateThreads {
			return "/forum/threads", nil
		}
		return "/threads", nil
	}
	if !forumPathPattern.MatchString(configured) || privateThreads && configured == "/threads" {
		return "", errors.New("app: forum thread path must be a distinct absolute route")
	}
	return configured, nil
}

func (h handlers) mountForumThreads(r chi.Router) {
	base := h.forumPath
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			forumResponse(w, http.StatusUnauthorized, nil, forumthread.ErrUnauthorized, "")
		})
	}
	r.Get(base, h.forumList)
	r.Get(base+"/{id}", h.forumRead)
	r.Get(base+"/{id}/replies", h.forumReplies)
	r.Post(base, validatedResourceBody(require, forumthread.DecodeCreate, h.forumCreate))
	r.Put(base+"/{id}", validatedResourceBody(require, forumthread.DecodeUpdate, h.forumUpdate))
	r.Delete(base+"/{id}", require(h.forumDelete))
	r.Post(base+"/{id}/replies", validatedResourceBody(require, forumthread.DecodeReply, h.forumReply))
	r.Delete(base+"/replies/{id}", require(h.forumDeleteReply))
	r.Post(base+"/{id}/vote", validatedResourceBody(require, forumthread.DecodeVote, h.forumVote(forumthread.ThreadVote)))
	r.Post(base+"/replies/{id}/vote", validatedResourceBody(require, forumthread.DecodeVote, h.forumVote(forumthread.ReplyVote)))
}

func (h handlers) forumList(w http.ResponseWriter, r *http.Request) {
	query, issues := forumthread.DecodeQuery(r.URL.Query())
	if len(issues) != 0 {
		validationmiddleware.WriteFailure(w, validationmiddleware.Options{}, issues)
		return
	}
	result, err := h.forum.List(r.Context(), query)
	forumResponse(w, 200, result, err, "Thread not found")
}

func (h handlers) forumRead(w http.ResponseWriter, r *http.Request) {
	result, err := h.forum.Read(r.Context(), chi.URLParam(r, "id"), true)
	forumResponse(w, 200, result, err, "Thread not found")
}

func (h handlers) forumReplies(w http.ResponseWriter, r *http.Request) {
	result, err := h.forum.Replies(r.Context(), chi.URLParam(r, "id"))
	forumResponse(w, 200, result, err, "Thread not found")
}

func (h handlers) forumCreate(w http.ResponseWriter, r *http.Request, viewer identity, input forumthread.NewThread) {
	result, err := h.forum.Create(r.Context(), viewer.UserID, input)
	forumResponse(w, 201, result, err, "Thread not found")
}

func (h handlers) forumUpdate(w http.ResponseWriter, r *http.Request, viewer identity, input forumthread.UpdateThread) {
	result, err := h.forum.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	forumResponse(w, 200, result, err, "Thread not found")
}

func (h handlers) forumDelete(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.forum.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	forumResponse(w, 204, nil, err, "Thread not found")
}

func (h handlers) forumReply(w http.ResponseWriter, r *http.Request, viewer identity, input forumthread.NewReply) {
	result, err := h.forum.Reply(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	forumResponse(w, 201, result, err, "Thread not found")
}

func (h handlers) forumDeleteReply(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.forum.DeleteReply(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	forumResponse(w, 204, nil, err, "Reply not found")
}

func (h handlers) forumVote(target forumthread.Target) func(http.ResponseWriter, *http.Request, identity, int64) {
	message := "Thread not found"
	if target == forumthread.ReplyVote {
		message = "Reply not found"
	}
	return func(w http.ResponseWriter, r *http.Request, viewer identity, value int64) {
		result, err := h.forum.CastVote(r.Context(), viewer.UserID, target, chi.URLParam(r, "id"), value)
		forumResponse(w, 200, result, err, message)
	}
}

func forumResponse(w http.ResponseWriter, status int, result any, err error, missing string) {
	switch {
	case errors.Is(err, forumthread.ErrNotFound):
		key := "thread.notFound"
		if missing == "Reply not found" {
			key = "reply.notFound"
		}
		httpmiddleware.WriteJSON(w, 404, object{"error": httpmiddleware.ErrorMessage(w, key, missing)})
	case errors.Is(err, forumthread.ErrUnavailable):
		httpmiddleware.WriteJSON(w, 400, object{"error": httpmiddleware.ErrorMessage(w, "thread.locked", "Thread is closed for replies")})
	case errors.Is(err, forumthread.ErrInput):
		httpmiddleware.WriteJSON(w, 400, object{"error": "Invalid forum request"})
	case errors.Is(err, forumthread.ErrUnauthorized):
		httpmiddleware.WriteJSON(w, 401, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
	case err != nil:
		httpmiddleware.WriteJSON(w, 500, object{"error": "Forum operation failed"})
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
