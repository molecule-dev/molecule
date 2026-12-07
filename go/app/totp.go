package app

import (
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
		verified := h.secondFactor.Verify(secret, input.Token, h.clock(), lastTimeStep(secrets))
		if !verified.Valid {
			userError(w, http.StatusForbidden, "invalidToken", "Invalid two-factor code.")
			return
		}
		updated, err := h.store.changeTOTP(r.Context(), session.UserID, secret, verified.TimeStep, enabled, h.clock().UTC())
		if err != nil {
			userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
			return
		}
		if !updated {
			userError(w, http.StatusForbidden, "invalidToken", "Invalid two-factor code.")
			return
		}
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
	secret := h.secondFactor.GenerateSecret()
	urls, err := h.secondFactor.URLs(h.reset.appName, name, secret)
	if err == nil {
		err = h.store.setPendingTOTP(r.Context(), session.UserID, secret)
	}
	if err != nil {
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, struct {
		twofactor.URLs
		Secret string `json:"secret"`
	}{URLs: urls, Secret: secret})
}
