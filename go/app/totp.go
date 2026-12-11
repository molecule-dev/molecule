package app

import (
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func (h handlers) twoFactor(w http.ResponseWriter, r *http.Request, session identity) {
	var input struct {
		Action string `json:"action"`
		Token  string `json:"token"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	secrets, err := h.store.userSecrets(r.Context(), session.UserID)
	if err != nil {
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	if secrets == nil {
		userError(w, http.StatusNotFound, "notFound", "User not found.")
		return
	}
	passwordHash, _ := secrets["passwordHash"].(string)
	if passwordHash == "" && (input.Action == "setup" || input.Action == "enable") {
		userError(w, http.StatusBadRequest, "twoFactorPasswordRequired", "Set a password before enabling two-factor authentication.")
		return
	}
	switch input.Action {
	case "setup":
		h.setupTOTP(w, r, session)
	case "enable", "disable":
		if input.Token == "" {
			userError(w, http.StatusBadRequest, "tokenRequired", "Two-factor code is required.")
			return
		}
		enabled := input.Action == "enable"
		key := "twoFactorSecret"
		if enabled {
			key = "pendingTwoFactorSecret"
		}
		secret, _ := secrets[key].(string)
		if secret == "" {
			if enabled {
				userError(w, http.StatusBadRequest, "noPendingTwoFactorSetup", "No pending two-factor setup.")
			} else {
				userError(w, http.StatusBadRequest, "twoFactorNotEnabled", "Two-factor authentication is disabled.")
			}
			return
		}
		after := lastTimeStep(secrets)
		verified, err := twofactor.Verify(h.registry, twofactor.VerifyParams{
			Secret: secret, Token: input.Token, Now: h.clock(), AfterTimeStep: &after,
		})
		if err != nil {
			if errors.Is(err, twofactor.ErrUnbonded) {
				userError(w, http.StatusInternalServerError, "twoFactorNotAvailable", "Two-factor authentication is not available.")
				return
			}
			userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
			return
		}
		if !verified.Valid {
			recordUserEvent(h.resourceEvents, "user.two_factor_failed", session.UserID, nil)
			userError(w, http.StatusForbidden, "invalidToken", "Invalid two-factor code.")
			return
		}
		updated, err := h.store.changeTOTP(r.Context(), session.UserID, secret, verified.TimeStep, enabled, h.clock().UTC())
		if err != nil {
			if errors.Is(err, twofactor.ErrUnbonded) {
				userError(w, http.StatusInternalServerError, "twoFactorNotAvailable", "Two-factor authentication is not available.")
				return
			}
			userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
			return
		}
		if !updated {
			recordUserEvent(h.resourceEvents, "user.two_factor_failed", session.UserID, nil)
			userError(w, http.StatusForbidden, "invalidToken", "Invalid two-factor code.")
			return
		}
		event := "user.two_factor_disabled"
		if enabled {
			event = "user.two_factor_enabled"
		}
		recordUserEvent(h.resourceEvents, event, session.UserID, nil)
		httpmiddleware.WriteJSON(w, http.StatusOK, object{"twoFactorEnabled": enabled})
	default:
		userError(w, http.StatusBadRequest, "invalidAction", "Invalid two-factor action.")
	}
}

func (h handlers) setupTOTP(w http.ResponseWriter, r *http.Request, session identity) {
	user, err := h.store.user(r.Context(), session.UserID)
	if err != nil || user == nil {
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	name, _ := user["username"].(string)
	if name == "" {
		name = session.UserID
	}
	secret, err := twofactor.GenerateSecret(h.registry)
	if err != nil {
		if errors.Is(err, twofactor.ErrUnbonded) {
			userError(w, http.StatusInternalServerError, "twoFactorNotAvailable", "Two-factor authentication is not available.")
			return
		}
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	urls, err := twofactor.GetURLs(h.registry, h.reset.appName, name, secret)
	if err != nil {
		if errors.Is(err, twofactor.ErrUnbonded) {
			userError(w, http.StatusInternalServerError, "twoFactorNotAvailable", "Two-factor authentication is not available.")
			return
		}
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	if err = h.store.setPendingTOTP(r.Context(), session.UserID, secret); err != nil {
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, struct {
		twofactor.URLs
		Secret string `json:"secret"`
	}{URLs: urls, Secret: secret})
}
