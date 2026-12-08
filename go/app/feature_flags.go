package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	requestvalidation "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/featureflag"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var featureFlagSchema = []string{
	`CREATE TABLE IF NOT EXISTS "feature_flags" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "project_id" UUID,
		"key" VARCHAR(120) NOT NULL, "name" VARCHAR(255) NOT NULL, "description" TEXT,
		"flag_type" VARCHAR(32) NOT NULL DEFAULT 'boolean' CHECK ("flag_type" IN ('boolean', 'multivariate', 'string', 'number')),
		"default_value" TEXT, "rollout_percentage" SMALLINT NOT NULL DEFAULT 0 CHECK ("rollout_percentage" BETWEEN 0 AND 100),
		"is_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
		"state" VARCHAR(20) NOT NULL DEFAULT 'off' CHECK ("state" IN ('on', 'off', 'killed', 'scheduled')),
		"environment" VARCHAR(64) NOT NULL DEFAULT 'production',
		"stale_days" SMALLINT NOT NULL DEFAULT 30 CHECK ("stale_days" BETWEEN 0 AND 32767),
		"created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL,
		UNIQUE ("user_id", "project_id", "key", "environment")
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "feature_flags_unscoped_key_index"
		ON "feature_flags" ("user_id", "environment", "key") WHERE "project_id" IS NULL`,
	`CREATE INDEX IF NOT EXISTS "feature_flags_user_list_index" ON "feature_flags" ("user_id", "updated_at", "created_at")`,
	`CREATE INDEX IF NOT EXISTS "feature_flags_project_id_index" ON "feature_flags" ("project_id")`,
	`CREATE INDEX IF NOT EXISTS "feature_flags_state_index" ON "feature_flags" ("state")`,
	`CREATE INDEX IF NOT EXISTS "feature_flags_environment_index" ON "feature_flags" ("environment")`,
	`CREATE TABLE IF NOT EXISTS "feature_flag_targeting_rules" (
		"id" UUID PRIMARY KEY NOT NULL, "flag_id" UUID NOT NULL REFERENCES "feature_flags" ("id") ON DELETE CASCADE,
		"attribute" VARCHAR(120) NOT NULL, "operator" VARCHAR(40) NOT NULL, "value" TEXT, "serve_value" TEXT,
		"priority" INTEGER NOT NULL DEFAULT 100 CHECK ("priority" BETWEEN 0 AND 10000), "description" TEXT,
		"created_at" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "feature_flag_targeting_rules_flag_priority_index"
		ON "feature_flag_targeting_rules" ("flag_id", "priority")`,
}

func (h handlers) mountFeatureFlags(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			featureFlagError(w, 401, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Get("/", func(w http.ResponseWriter, r *http.Request) {
		query, issues := featureflag.ParseList(r.URL.Query())
		if !validFeatureFlagInput(w, issues) {
			return
		}
		require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			data, err := h.featureFlags.List(r.Context(), viewer.UserID, query)
			writeFlagResult(w, 200, data, err)
		})(w, r)
	})
	r.Get("/{id}", require(h.getFeatureFlag))
	r.Post("/", featureFlagBody(featureflag.ParseCreate, func(w http.ResponseWriter, r *http.Request, input featureflag.CreateInput) {
		require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			record, err := h.featureFlags.Create(r.Context(), viewer.UserID, input)
			writeFlagResult(w, 201, record, err)
		})(w, r)
	}))
	r.Put("/{id}", featureFlagBody(featureflag.ParseUpdate, func(w http.ResponseWriter, r *http.Request, input featureflag.UpdateInput) {
		require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			if id := validFlagID(w, r); id != "" {
				record, err := h.featureFlags.Update(r.Context(), viewer.UserID, id, input)
				writeFlagResult(w, 200, record, err)
			}
		})(w, r)
	}))
	r.Delete("/{id}", require(h.deleteFeatureFlag))
	r.Get("/{id}/rules", require(h.listFeatureFlagRules))
	r.Post("/{id}/rules", featureFlagBody(featureflag.ParseRule, func(w http.ResponseWriter, r *http.Request, input featureflag.RuleInput) {
		require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			if id := validFlagID(w, r); id != "" {
				record, err := h.featureFlags.AddRule(r.Context(), viewer.UserID, id, input)
				writeFlagResult(w, 201, record, err)
			}
		})(w, r)
	}))
	r.Delete("/{id}/rules/{ruleId}", require(h.deleteFeatureFlagRule))
}

func (h handlers) getFeatureFlag(w http.ResponseWriter, r *http.Request, viewer identity) {
	if id := validFlagID(w, r); id != "" {
		record, err := h.featureFlags.Get(r.Context(), viewer.UserID, id)
		writeFlagResult(w, 200, record, err)
	}
}

func (h handlers) deleteFeatureFlag(w http.ResponseWriter, r *http.Request, viewer identity) {
	if id := validFlagID(w, r); id != "" {
		err := h.featureFlags.Delete(r.Context(), viewer.UserID, id)
		writeFlagResult(w, 204, nil, err)
	}
}

func (h handlers) listFeatureFlagRules(w http.ResponseWriter, r *http.Request, viewer identity) {
	if id := validFlagID(w, r); id != "" {
		records, err := h.featureFlags.ListRules(r.Context(), viewer.UserID, id)
		writeFlagResult(w, 200, records, err)
	}
}

func (h handlers) deleteFeatureFlagRule(w http.ResponseWriter, r *http.Request, viewer identity) {
	flagID, ruleID := chi.URLParam(r, "id"), chi.URLParam(r, "ruleId")
	if !isID(flagID) || !isID(ruleID) {
		writeFlagResult(w, 404, nil, featureflag.ErrRuleNotFound)
		return
	}
	err := h.featureFlags.DeleteRule(r.Context(), viewer.UserID, flagID, ruleID)
	writeFlagResult(w, 204, nil, err)
}

func validFlagID(w http.ResponseWriter, r *http.Request) string {
	id := chi.URLParam(r, "id")
	if !isID(id) {
		writeFlagResult(w, 404, nil, featureflag.ErrFlagNotFound)
		return ""
	}
	return id
}

func featureFlagBody[T any](parse func(map[string]json.RawMessage) (T, []validation.Issue),
	next func(http.ResponseWriter, *http.Request, T)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var raw map[string]json.RawMessage
		if !httpmiddleware.ParseJSON(r, w, &raw) {
			return
		}
		input, issues := parse(raw)
		if validFeatureFlagInput(w, issues) {
			next(w, r, input)
		}
	}
}

func validFeatureFlagInput(w http.ResponseWriter, issues []validation.Issue) bool {
	if len(issues) == 0 {
		return true
	}
	requestvalidation.WriteFailure(w, requestvalidation.Options{}, issues)
	return false
}

func writeFlagResult(w http.ResponseWriter, status int, result any, err error) {
	switch {
	case errors.Is(err, featureflag.ErrFlagNotFound):
		featureFlagError(w, 404, "flag.notFound", "Flag not found")
	case errors.Is(err, featureflag.ErrRuleNotFound):
		featureFlagError(w, 404, "rule.notFound", "Rule not found")
	case err != nil:
		featureFlagError(w, 500, "server.error.internal", "Internal server error.")
	case status == http.StatusNoContent:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}

func featureFlagError(w http.ResponseWriter, status int, key, fallback string) {
	httpmiddleware.WriteJSON(w, status, object{"error": httpmiddleware.ErrorMessage(w, key, fallback)})
}
