package apple

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var _ payments.NotificationVerifier = (*Provider)(nil)

var subscriptionEventTypes = map[string]string{
	"SUBSCRIBED":                "renewed",
	"DID_RENEW":                 "renewed",
	"DID_CHANGE_RENEWAL_STATUS": "renewed",
	"DID_CHANGE_RENEWAL_PREF":   "renewed",
	"OFFER_REDEEMED":            "renewed",
	"PRICE_INCREASE":            "renewed",
	"RENEWAL_EXTENDED":          "renewed",
	"REFUND_REVERSED":           "renewed",
	"INITIAL_BUY":               "renewed",
	"INTERACTIVE_RENEWAL":       "renewed",
	"DID_RECOVER":               "renewed",
	"PRICE_INCREASE_CONSENT":    "renewed",
	"DID_FAIL_TO_RENEW":         "expired",
	"EXPIRED":                   "expired",
	"GRACE_PERIOD_EXPIRED":      "expired",
	"CANCEL":                    "canceled",
	"REFUND":                    "refund",
	"REVOKE":                    "canceled",
}

// SubscriptionEvent maps an authenticated App Store notification type to the shared payment vocabulary.
func SubscriptionEvent(event string) string {
	if mapped, ok := subscriptionEventTypes[event]; ok {
		return mapped
	}
	return strings.ToLower(event)
}

func (p *Provider) VerifyNotification(ctx context.Context, _ http.Header, raw []byte, now time.Time) (payments.Notification, error) {
	var body struct {
		SignedPayload string
		LegacyType    string `json:"notification_type"`
		LatestReceipt string `json:"latest_receipt"`
		Unified       struct {
			LatestReceipt string `json:"latest_receipt"`
		} `json:"unified_receipt"`
	}
	if len(raw) > 2<<20 || json.Unmarshal(raw, &body) != nil {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if err := ctx.Err(); err != nil {
		return payments.Notification{}, err
	}
	if body.SignedPayload != "" {
		return p.verifyV2(body.SignedPayload, now)
	}
	if body.LegacyType == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if body.LegacyType == "TEST" || body.LegacyType == "CONSUMPTION_REQUEST" {
		return payments.Notification{}, nil
	}
	receipt := body.Unified.LatestReceipt
	if receipt == "" {
		receipt = body.LatestReceipt
	}
	return p.verifyV1(ctx, receipt, now)
}

func (p *Provider) verifyV1(ctx context.Context, data string, now time.Time) (payments.Notification, error) {
	if data == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	// Legacy notification fields are unsigned. Derive the entire change from Apple's authenticated receipt response.
	receipt, err := p.VerifyReceipt(ctx, data, false)
	if err != nil {
		return payments.Notification{}, err
	}
	if *receipt.Status != 21006 {
		if err := receiptError(*receipt.Status); err != nil {
			return payments.Notification{}, err
		}
	}
	if bundle := p.bundle(); bundle != "" && receipt.Receipt.BundleID != bundle {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if p.config.AppAppleID != 0 && !strings.EqualFold(receipt.Environment, "sandbox") && receipt.Receipt.AppItemID != p.config.AppAppleID {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	item, expires := latest(receipt)
	if item.OriginalTransactionID == "" || item.ProductID == "" || expires == nil {
		return payments.Notification{}, payments.ErrInvalidProof
	}
	result := payments.Notification{TransactionID: item.OriginalTransactionID, ProductID: item.ProductID, OccurredAt: now,
		Status: payments.Active, AutoRenews: autoRenews(receipt, item, now), ExpiresAt: expires}
	if date := milliseconds(receipt.RequestDateMS); date != nil {
		result.OccurredAt = *date
	} else if date := milliseconds(receipt.Receipt.RequestDateMS); date != nil {
		result.OccurredAt = *date
	}
	if item.canceled() || *receipt.Status == 21006 || !expires.After(now) {
		result.Revoked, result.AutoRenews, result.Status = true, false, payments.Expired
	}
	identity := fmt.Sprintf("%s\x00%s\x00%s\x00%d\x00%t\x00%t", item.OriginalTransactionID, item.TransactionID, item.ProductID,
		expires.UnixMilli(), result.Revoked, result.AutoRenews)
	digest := sha256.Sum256([]byte(identity))
	result.ID = "apple-v1-" + hex.EncodeToString(digest[:16])
	return result, nil
}

type signedNotification struct {
	NotificationUUID string
	NotificationType string
	Subtype          string
	SignedDate       int64
	Data             struct {
		BundleID              string
		AppAppleID            int64
		Environment           string
		Status                int
		SignedTransactionInfo string
		SignedRenewalInfo     string
	}
}

type signedTransaction struct {
	TransactionID         string
	OriginalTransactionID string
	ProductID             string
	BundleID              string
	Environment           string
	ExpiresDate           int64
	RevocationDate        int64
}

func (p *Provider) verifyV2(payload string, now time.Time) (payments.Notification, error) {
	raw, err := p.verifyJWS(payload, now)
	var outer signedNotification
	if err != nil || json.Unmarshal(raw, &outer) != nil || outer.NotificationUUID == "" || outer.NotificationType == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	bundle := p.bundle()
	if bundle == "" {
		return payments.Notification{}, payments.ErrProviderConfig
	}
	if outer.Data.BundleID != bundle || outer.SignedDate < 1 || outer.SignedDate > now.Add(5*time.Minute).UnixMilli() ||
		outer.Data.Environment != "Production" && outer.Data.Environment != "Sandbox" ||
		outer.Data.Environment == "Sandbox" && !p.allowSandbox() ||
		outer.Data.Environment == "Production" && p.config.AppAppleID != 0 && outer.Data.AppAppleID != p.config.AppAppleID {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if outer.NotificationType == "TEST" || outer.NotificationType == "CONSUMPTION_REQUEST" {
		return payments.Notification{}, nil
	}
	return p.verifyV2Transaction(now, outer)
}

func (p *Provider) verifyV2Transaction(now time.Time, outer signedNotification) (payments.Notification, error) {
	raw, err := p.verifyJWS(outer.Data.SignedTransactionInfo, now)
	var item signedTransaction
	if err != nil || json.Unmarshal(raw, &item) != nil {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	txID := item.OriginalTransactionID
	if txID == "" {
		txID = item.TransactionID
	}
	if txID == "" || item.ProductID == "" ||
		item.BundleID != outer.Data.BundleID || item.Environment != outer.Data.Environment {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	result := payments.Notification{ID: outer.NotificationUUID, TransactionID: txID, ProductID: item.ProductID,
		OccurredAt: time.UnixMilli(outer.SignedDate).UTC(), Status: payments.Active}
	if item.ExpiresDate > 0 && item.ExpiresDate < 253402300800000 {
		date := time.UnixMilli(item.ExpiresDate).UTC()
		result.ExpiresAt = &date
	}
	if outer.Data.SignedRenewalInfo != "" {
		var renewal struct {
			OriginalTransactionID  string
			Environment            string
			AutoRenewStatus        *int
			GracePeriodExpiresDate int64
		}
		if update, err := p.verifyJWS(outer.Data.SignedRenewalInfo, now); err == nil && json.Unmarshal(update, &renewal) == nil &&
			(renewal.OriginalTransactionID == "" || renewal.OriginalTransactionID == txID) &&
			(renewal.Environment == "" || renewal.Environment == item.Environment) {
			if renewal.AutoRenewStatus != nil && (*renewal.AutoRenewStatus == 0 || *renewal.AutoRenewStatus == 1) {
				result.AutoRenews = *renewal.AutoRenewStatus == 1
			}
			if outer.Data.Status == 4 && renewal.GracePeriodExpiresDate > item.ExpiresDate && renewal.GracePeriodExpiresDate < 253402300800000 {
				grace := time.UnixMilli(renewal.GracePeriodExpiresDate).UTC()
				result.ExpiresAt = &grace
			}
		}
	}
	switch outer.NotificationType {
	case "REFUND", "REVOKE", "CANCEL":
		result.Revoked = true
	case "EXPIRED", "GRACE_PERIOD_EXPIRED":
		if result.ExpiresAt != nil && result.ExpiresAt.After(now) {
			return payments.Notification{}, nil
		}
		result.Revoked = true
	case "DID_FAIL_TO_RENEW":
		result.Revoked = outer.Subtype != "GRACE_PERIOD" && (result.ExpiresAt == nil || !result.ExpiresAt.After(now))
	case "SUBSCRIBED", "DID_RENEW", "DID_CHANGE_RENEWAL_STATUS", "DID_CHANGE_RENEWAL_PREF",
		"OFFER_REDEEMED", "PRICE_INCREASE", "RENEWAL_EXTENDED", "REFUND_REVERSED",
		"INITIAL_BUY", "INTERACTIVE_RENEWAL", "DID_RECOVER", "PRICE_INCREASE_CONSENT":
		if item.RevocationDate != 0 || outer.Data.Status == 5 {
			result.Revoked = true
		} else if result.ExpiresAt == nil || !result.ExpiresAt.After(now) {
			return payments.Notification{}, nil
		}
	default:
		return payments.Notification{}, nil
	}
	if result.Revoked {
		result.Status, result.AutoRenews = payments.Expired, false
	}
	return result, nil
}
