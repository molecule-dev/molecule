package app

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	qrcode "github.com/skip2/go-qrcode"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

var totpEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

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
		step, valid := verifyTOTP(secret, input.Token, h.clock(), lastTimeStep(secrets))
		if !valid {
			userError(w, http.StatusForbidden, "invalidToken", "Invalid two-factor code.")
			return
		}
		updated, err := h.store.changeTOTP(r.Context(), session.UserID, secret, step, enabled, h.clock().UTC())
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
	raw := [20]byte{}
	rand.Read(raw[:])
	secret := totpEncoding.EncodeToString(raw[:])
	parameters := url.Values{"secret": {secret}, "issuer": {"App"}}
	keyURL := (&url.URL{Scheme: "otpauth", Host: "totp", Path: "/App:" + name, RawQuery: parameters.Encode()}).String()
	image, err := qrcode.Encode(keyURL, qrcode.Medium, 256)
	if err == nil {
		err = h.store.setPendingTOTP(r.Context(), session.UserID, secret)
	}
	if err != nil {
		userError(w, http.StatusInternalServerError, "twoFactorOperationFailed", "Two-factor operation failed.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{
		"keyUrl": keyURL, "QRImageUrl": "data:image/png;base64," + base64.StdEncoding.EncodeToString(image), "secret": secret,
	})
}

func verifyTOTP(secret, token string, now time.Time, last int64) (int64, bool) {
	token = strings.Join(strings.Fields(token), "")
	if len(token) != 6 || strings.IndexFunc(token, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return 0, false
	}
	key, err := totpEncoding.DecodeString(secret)
	if err != nil || len(key) == 0 {
		return 0, false
	}
	period := now.Unix() / 30
	for _, offset := range []int64{0, -1, -2, 1} {
		step := period + offset
		if step > last && subtle.ConstantTimeCompare([]byte(totpCode(key, step)), []byte(token)) == 1 {
			return step, true
		}
	}
	return 0, false
}

func totpCode(key []byte, step int64) string {
	value := [8]byte{}
	binary.BigEndian.PutUint64(value[:], uint64(step))
	mac := hmac.New(sha1.New, key) // TOTP authenticators default to HMAC-SHA-1.
	mac.Write(value[:])
	digest := mac.Sum(nil)
	offset := digest[len(digest)-1] & 15
	code := binary.BigEndian.Uint32(digest[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", code%1_000_000)
}
