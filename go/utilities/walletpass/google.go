package walletpass

import (
	"net/mail"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const DefaultGoogleSaveURL = "https://pay.google.com/gp/v/save/"

type PassType string

const (
	EventTicket PassType = "eventTicket"
	Offer       PassType = "offer"
	Coupon      PassType = "coupon"
	Loyalty     PassType = "loyalty"
	GiftCard    PassType = "giftCard"
	Flight      PassType = "flight"
	Transit     PassType = "transit"
	Generic     PassType = "generic"
)

type GoogleClass map[string]any
type GoogleObject map[string]any

type GoogleServiceAccount struct {
	ClientEmail string
	PrivateKey  string
}

func (GoogleServiceAccount) String() string               { return "Google Wallet service account" }
func (a GoogleServiceAccount) GoString() string           { return a.String() }
func (GoogleServiceAccount) MarshalJSON() ([]byte, error) { return []byte("{}"), nil }

type GoogleOptions struct {
	Class          GoogleClass
	Object         GoogleObject
	ServiceAccount GoogleServiceAccount
	Origins        []string
	PassType       PassType
	Now            func() time.Time
}

func httpsURL(raw string) bool {
	url, err := url.Parse(raw)
	return err == nil && url.Scheme == "https" && url.Hostname() != "" && url.User == nil && url.Fragment == ""
}

func validOrigin(raw string) bool {
	if raw == "" || strings.ContainsAny(raw, "\\ \r\n\x00") {
		return false
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	target, err := url.Parse(raw)
	return err == nil && target.Scheme == "https" && target.Hostname() != "" && target.User == nil &&
		(target.Path == "" || target.Path == "/") && target.RawQuery == "" && !target.ForceQuery && target.Fragment == ""
}

func CreateGoogleWalletJWT(input GoogleOptions) (string, error) {
	passType := input.PassType
	if passType == "" {
		passType = EventTicket
	} else if passType == Coupon {
		passType = Offer
	}
	switch passType {
	case EventTicket, Offer, Loyalty, GiftCard, Flight, Transit, Generic:
	default:
		return "", ErrInput
	}
	class, _ := input.Class["id"].(string)
	object, _ := input.Object["id"].(string)
	ref, _ := input.Object["classId"].(string)
	classIssuer, classSuffix, classValid := strings.Cut(class, ".")
	objectIssuer, objectSuffix, objectValid := strings.Cut(object, ".")
	if !classValid || !objectValid || classIssuer == "" || objectIssuer != classIssuer ||
		classSuffix == "" || objectSuffix == "" || ref != class {
		return "", ErrInput
	}
	email, err := mail.ParseAddress(input.ServiceAccount.ClientEmail)
	if err != nil || email.Address != input.ServiceAccount.ClientEmail {
		return "", ErrInput
	}
	key, err := parseRSA(input.ServiceAccount.PrivateKey, "")
	if err != nil {
		return "", err
	}
	origins := input.Origins
	if origins == nil {
		origins = []string{"https://wallet.google"}
	}
	for _, origin := range origins {
		if !validOrigin(origin) {
			return "", ErrInput
		}
	}
	clock := input.Now
	if clock == nil {
		clock = time.Now
	}
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"iss": input.ServiceAccount.ClientEmail, "aud": "google", "typ": "savetowallet",
		"iat": clock().Unix(), "origins": origins,
		"payload": map[string]any{string(passType) + "Classes": []GoogleClass{input.Class}, string(passType) + "Objects": []GoogleObject{input.Object}},
	})
	encoded, err := token.SignedString(key)
	if err != nil {
		return "", ErrSignature
	}
	return encoded, nil
}
