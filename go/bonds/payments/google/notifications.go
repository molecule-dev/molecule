package google

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var _ payments.NotificationVerifier = (*Provider)(nil)

type subscriptionNotice struct {
	NotificationType int
	PurchaseToken    string
	SubscriptionID   string
}

type productNotice struct {
	NotificationType int
	PurchaseToken    string
	SKU              string
}

type voidedNotice struct {
	PurchaseToken string
	OrderID       string
	RefundType    int
}

func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, raw []byte, now time.Time) (payments.Notification, error) {
	if p.config.AuthenticatePush == nil {
		return payments.Notification{}, payments.ErrProviderConfig
	}
	if err := p.config.AuthenticatePush(ctx, headers.Clone()); err != nil {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	var envelope struct {
		Message struct {
			MessageID string          `json:"messageId"`
			Data      json.RawMessage `json:"data"`
		}
	}
	if len(raw) > 2<<20 || json.Unmarshal(raw, &envelope) != nil || envelope.Message.MessageID == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	trimmed := bytes.TrimSpace(envelope.Message.Data)
	if len(trimmed) == 0 {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	var data []byte
	if trimmed[0] == '"' {
		var encoded string
		if json.Unmarshal(trimmed, &encoded) != nil {
			return payments.Notification{}, payments.ErrInvalidSignature
		}
		var err error
		data, err = base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return payments.Notification{}, payments.ErrInvalidSignature
		}
	} else if trimmed[0] == '{' {
		data = trimmed
	} else {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	var event struct {
		PackageName                string
		EventTimeMillis            string
		SubscriptionNotification   *subscriptionNotice
		OneTimeProductNotification *productNotice
		VoidedPurchaseNotification *voidedNotice
		TestNotification           *struct{}
	}
	if json.Unmarshal(data, &event) != nil {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	app, err := p.application()
	if err != nil {
		return payments.Notification{}, err
	}
	if event.PackageName != app {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	occurred, err := strconv.ParseInt(event.EventTimeMillis, 10, 64)
	if err != nil || occurred < 1 || occurred > now.Add(5*time.Minute).UnixMilli() {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	count := 0
	for _, present := range []bool{event.SubscriptionNotification != nil, event.OneTimeProductNotification != nil,
		event.VoidedPurchaseNotification != nil, event.TestNotification != nil} {
		if present {
			count++
		}
	}
	if count != 1 {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	result := payments.Notification{ID: envelope.Message.MessageID, OccurredAt: time.UnixMilli(occurred).UTC()}
	switch {
	case event.SubscriptionNotification != nil:
		return p.subscriptionNotification(ctx, result, *event.SubscriptionNotification, now)
	case event.OneTimeProductNotification != nil:
		return p.productNotification(ctx, result, *event.OneTimeProductNotification)
	case event.VoidedPurchaseNotification != nil:
		voided := event.VoidedPurchaseNotification
		if voided.PurchaseToken == "" || voided.OrderID == "" {
			return payments.Notification{}, payments.ErrInvalidSignature
		}
		result.TransactionID, result.Status, result.Revoked = orderFamily(voided.OrderID), payments.Canceled, true
		return result, nil
	default:
		return payments.Notification{}, nil
	}
}

func (p *Provider) subscriptionNotification(ctx context.Context, result payments.Notification, notice subscriptionNotice, now time.Time) (payments.Notification, error) {
	if notice.PurchaseToken == "" || notice.SubscriptionID == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if notice.NotificationType < 1 || notice.NotificationType > 13 {
		return payments.Notification{}, nil
	}
	purchase, err := p.VerifySubscription(ctx, notice.PurchaseToken)
	if err != nil {
		return payments.Notification{}, err
	}
	if purchase.TestPurchase != nil && !p.config.AllowTestPurchases {
		return payments.Notification{}, payments.ErrInvalidProof
	}
	item, expires := purchase.line(notice.SubscriptionID)
	if expires == nil {
		return payments.Notification{}, payments.ErrInvalidProof
	}
	status := state(purchase.State)
	entitled := (status == payments.Active || status == payments.Canceled) && expires.After(now)
	terminal := notice.NotificationType == 12 || notice.NotificationType == 13
	if terminal == entitled {
		return payments.Notification{}, nil
	}
	if status == payments.Canceled && entitled {
		status = payments.Active
	}
	result.TransactionID, result.ProductID, result.CustomerID, result.ExpiresAt =
		orderFamily(item.LatestSuccessfulOrderID), item.ProductID, tokenHash(notice.PurchaseToken), expires
	result.Status, result.Revoked = status, terminal
	if renews := item.renews(); renews != nil {
		result.AutoRenews = *renews
	}
	return result, nil
}

func (p *Provider) productNotification(ctx context.Context, result payments.Notification, notice productNotice) (payments.Notification, error) {
	if notice.NotificationType != 1 && notice.NotificationType != 2 {
		return payments.Notification{}, nil
	}
	purchase, err := p.VerifyProduct(ctx, notice.SKU, notice.PurchaseToken)
	if err != nil {
		return payments.Notification{}, err
	}
	if purchase.OrderID == "" || purchase.PurchaseType != nil && *purchase.PurchaseType == 0 && !p.config.AllowTestPurchases {
		return payments.Notification{}, payments.ErrInvalidProof
	}
	switch {
	case notice.NotificationType == 1 && *purchase.PurchaseState == 0:
		if purchase.AcknowledgementState == nil || *purchase.AcknowledgementState != 1 {
			// Acknowledgement is non-fatal after verification, mirroring verifyPurchase.
			_ = p.AcknowledgeProduct(ctx, notice.SKU, notice.PurchaseToken)
		}
		result.Status = payments.Active
	case notice.NotificationType == 2 && *purchase.PurchaseState == 1:
		result.Status, result.Revoked = payments.Canceled, true
	default:
		return payments.Notification{}, nil
	}
	result.TransactionID, result.ProductID = purchase.OrderID, notice.SKU
	return result, nil
}
