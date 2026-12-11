package billingroutes

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type Price struct {
	Period        string  `json:"period"`
	Price         string  `json:"price"`
	StripePriceID *string `json:"stripePriceId"`
	Savings       string  `json:"savings,omitempty"`
}

type PricingTier struct {
	Key     string          `json:"key"`
	Name    string          `json:"name"`
	Prices  []Price         `json:"prices"`
	Limits  json.RawMessage `json:"limits"`
	PerSeat bool            `json:"perSeat,omitempty"`
}

type Status struct {
	PlanKey  string          `json:"planKey"`
	Category string          `json:"category"`
	Name     string          `json:"name"`
	Limits   json.RawMessage `json:"limits"`
	IsFree   bool            `json:"isFree"`
}

type SubscriptionUpdate struct {
	CheckoutURL  string
	Updated      bool
	Subscription *SubscriptionState
}

type SubscriptionState struct {
	ExpiresAt  string `json:"expiresAt,omitempty"`
	AutoRenews bool   `json:"autoRenews"`
}

type Provider struct {
	UpdateSubscription func(context.Context, string, string) (SubscriptionUpdate, error)
	CancelSubscription func(context.Context, string) (bool, error)
	Portal             func(context.Context, string, string) (string, error)
}

type PlanState struct {
	Key       string
	ExpiresAt *time.Time
}

type Config struct {
	Tiers              *Tiers
	Provider           *Provider
	ProviderName       string
	AllowLocalCheckout bool
	ResolveUser        func(*http.Request) string
	GetPricing         func() []PricingTier
	FormatPrice        func(int64, string) string
	ResolveStatus      func(context.Context, string, *http.Request) (*Status, error)
	UserPlan           func(context.Context, string) (PlanState, error)
	Plans              payments.PlanService
	Redirects          payments.Redirects
	Clock              func() time.Time
	Logger             logger.Logger
	Secrets            *secrets.Service
}

type handler struct{ config Config }

func New(cfg Config) (http.Handler, error) {
	if cfg.Tiers == nil || len(cfg.Tiers.ordered) == 0 {
		return nil, ErrTier
	}
	if cfg.ResolveUser == nil {
		return nil, errors.New("billing routes: an authentication resolver is required")
	}
	if cfg.FormatPrice == nil {
		cfg.FormatPrice = USD
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	if cfg.Provider != nil {
		provider := *cfg.Provider
		cfg.Provider = &provider
	}
	if cfg.Secrets != nil {
		if err := cfg.Secrets.Register(SecretDefinitions()...); err != nil {
			return nil, err
		}
	}
	if plans, ok := cfg.Plans.(writablePlans); ok {
		if err := registerTiers(cfg.Tiers, cfg.ProviderName, plans); err != nil {
			return nil, err
		}
	}
	h := handler{cfg}
	h.warnUnpricedTiers()
	router := http.NewServeMux()
	router.HandleFunc("GET /tiers", h.tiers)
	router.HandleFunc("GET /status", h.authorized(h.status))
	router.HandleFunc("POST /checkout", h.authorized(h.checkout))
	router.HandleFunc("POST /cancel", h.authorized(h.cancel))
	router.HandleFunc("POST /portal", h.authorized(h.portal))
	return router, nil
}

func (h handler) warnUnpricedTiers() {
	if h.config.Logger == nil || h.config.GetPricing != nil {
		return
	}
	var ids []string
	for _, tier := range h.config.Tiers.ordered {
		if tier.isFree() {
			continue
		}
		if tier.StripePriceID != "" {
			return
		}
		ids = append(ids, tier.ID)
	}
	if len(ids) > 0 {
		h.config.Logger.Log(context.Background(), logger.Warn, "Billing tiers require provider price IDs before checkout can sell them", logger.Field{Key: "tiers", Value: ids})
	}
}

func (h handler) authorized(next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		user := h.config.ResolveUser(r)
		if user == "" {
			failed(w, 401, "auth.unauthorized", "Authentication required.")
			return
		}
		next(w, r, user)
	}
}

type failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func failed(w http.ResponseWriter, status int, code, message string) {
	httpmiddleware.WriteJSON(w, status, failure{Code: code, Message: httpmiddleware.ErrorMessage(w, code, message)})
}

func unavailable(w http.ResponseWriter) {
	failed(w, 503, "billing.providerUnavailable", "Billing provider unavailable. Try again later.")
}

func configError(w http.ResponseWriter, err error) bool {
	if tagged, ok := payments.ConfigNotConfigured(err); ok {
		httpmiddleware.WriteJSON(w, tagged.StatusCode(), failure{Code: tagged.ErrorKey(), Message: tagged.Error()})
		return true
	}
	if !errors.Is(err, payments.ErrProviderConfig) {
		return false
	}
	failed(w, 503, payments.ConfigNotConfiguredKey, "Billing provider configuration is incomplete.")
	return true
}

func (h handler) readInput(w http.ResponseWriter, r *http.Request, input any) bool {
	if r.Body == nil || r.Body == http.NoBody {
		return true
	}
	return httpmiddleware.ParseJSON(r, w, input)
}

func (h handler) checkout(w http.ResponseWriter, r *http.Request, user string) {
	var input map[string]any
	if !h.readInput(w, r, &input) {
		return
	}
	price, _ := input["priceId"].(string)
	if price == "" {
		failed(w, 400, "billing.invalidPriceId", "Body must include a non-empty priceId.")
		return
	}
	if _, allowed := h.config.Tiers.ByPrice(price); !allowed {
		failed(w, 400, "billing.unknownPriceId", "Unknown priceId \""+price+"\".")
		return
	}
	if h.config.Provider == nil || h.config.Provider.UpdateSubscription == nil {
		unavailable(w)
		return
	}
	result, err := h.config.Provider.UpdateSubscription(r.Context(), user, price)
	if configError(w, err) {
		return
	}
	if err == nil && h.hostedURL(result.CheckoutURL) {
		httpmiddleware.WriteJSON(w, 200, map[string]string{"checkoutUrl": result.CheckoutURL})
		return
	}
	if err == nil && result.CheckoutURL == "" && result.Updated {
		httpmiddleware.WriteJSON(w, 200, struct {
			Updated      bool               `json:"updated"`
			Subscription *SubscriptionState `json:"subscription,omitempty"`
		}{true, result.Subscription})
		return
	}
	failed(w, 502, "billing.checkoutFailed", "Could not start checkout. Try again later.")
}

func (h handler) cancel(w http.ResponseWriter, r *http.Request, user string) {
	if h.config.Provider == nil || h.config.Provider.CancelSubscription == nil {
		unavailable(w)
		return
	}
	ok, err := h.config.Provider.CancelSubscription(r.Context(), user)
	if configError(w, err) {
		return
	}
	switch {
	case err != nil:
		failed(w, 502, "billing.cancelFailed", "No active subscription to cancel.")
	case !ok:
		failed(w, 400, "billing.cancelFailed", "No active subscription to cancel.")
	default:
		httpmiddleware.WriteJSON(w, 200, map[string]bool{"canceled": true})
	}
}

func (h handler) portal(w http.ResponseWriter, r *http.Request, user string) {
	if h.config.Provider == nil {
		unavailable(w)
		return
	}
	if h.config.Provider.Portal == nil {
		failed(w, 501, "billing.portalNotSupported", "The configured billing provider does not support customer-portal sessions.")
		return
	}
	var input map[string]any
	if !h.readInput(w, r, &input) {
		return
	}
	returnPath := ""
	if path, ok := input["returnPath"].(string); ok {
		returnPath = path
	} else if origin := h.config.Redirects.Origin(); origin != "" {
		if candidate, ok := input["returnUrl"].(string); ok && strings.HasPrefix(candidate, origin+"/") {
			returnPath = strings.TrimPrefix(candidate, origin)
		}
	}
	returnURL, err := h.config.Redirects.BillingPortal(returnPath)
	if configError(w, err) {
		return
	}
	var target string
	if err == nil {
		target, err = h.config.Provider.Portal(r.Context(), user, returnURL)
	}
	if configError(w, err) {
		return
	}
	if err != nil || !h.hostedURL(target) {
		failed(w, 502, "billing.portalFailed", "Could not create customer-portal session. Try again later.")
		return
	}
	httpmiddleware.WriteJSON(w, 200, map[string]string{"url": target})
}

func (h handler) tiers(w http.ResponseWriter, _ *http.Request) {
	purchasable := h.config.Provider != nil && h.config.Provider.UpdateSubscription != nil
	data := make([]PricingTier, 0, len(h.config.Tiers.ordered))
	if h.config.GetPricing != nil {
		for _, tier := range h.config.GetPricing() {
			tier.Prices = slices.Clone(tier.Prices)
			if !purchasable {
				for i := range tier.Prices {
					tier.Prices[i].StripePriceID = nil
				}
			}
			data = append(data, tier)
		}
	} else {
		for _, tier := range h.config.Tiers.All() {
			period, amount := tier.PeriodAndPrice()
			price := Price{Period: period, Price: h.config.FormatPrice(amount, period)}
			if purchasable && tier.StripePriceID != "" {
				price.StripePriceID = &tier.StripePriceID
			}
			data = append(data, PricingTier{Key: tier.ID, Name: tier.Name, Prices: []Price{price}, Limits: tier.Limits})
		}
	}
	httpmiddleware.WriteJSON(w, 200, struct {
		Data []PricingTier `json:"data"`
	}{data})
}

func (h handler) status(w http.ResponseWriter, r *http.Request, user string) {
	ctx := r.Context()
	if h.config.ResolveStatus != nil {
		value, err := h.config.ResolveStatus(ctx, user, r)
		if err != nil {
			failed(w, 502, "billing.statusFailed", "Could not load billing status. Try again later.")
			return
		}
		if value != nil {
			httpmiddleware.WriteJSON(w, 200, value)
			return
		}
	}
	value, err := h.storedStatus(ctx, user)
	if err != nil {
		failed(w, 502, "billing.statusFailed", "Could not load billing status. Try again later.")
		return
	}
	httpmiddleware.WriteJSON(w, 200, value)
}

func (h handler) storedStatus(ctx context.Context, user string) (Status, error) {
	fallback := snapshot(h.config.Tiers.ordered[0])
	if h.config.UserPlan == nil {
		return fallback, nil
	}
	stored, err := h.config.UserPlan(ctx, user)
	if err != nil || stored.Key == "" || stored.ExpiresAt != nil && stored.ExpiresAt.Before(h.config.Clock()) {
		return fallback, err
	}
	if tier, ok := h.config.Tiers.Get(stored.Key); ok {
		return snapshot(tier), nil
	}
	if h.config.Plans != nil {
		if plan, found := h.config.Plans.FindByKey(stored.Key); found {
			name := plan.Title
			if name == "" {
				name = stored.Key
			}
			return statusFor(stored.Key, name, json.RawMessage("{}"), !plan.Capabilities["premium"]), nil
		}
	}
	return fallback, nil
}

func snapshot(tier Tier) Status { return statusFor(tier.ID, tier.Name, tier.Limits, tier.isFree()) }

func statusFor(id, name string, limits json.RawMessage, free bool) Status {
	category := id
	if free {
		category = "free"
	}
	return Status{id, category, name, limits, free}
}

func (h handler) hostedURL(raw string) bool {
	uri, err := url.Parse(raw)
	if err != nil || uri.Hostname() == "" || uri.User != nil || uri.Opaque != "" || strings.ContainsAny(uri.Path, "\\\r\n\t") {
		return false
	}
	loopback := isLoopbackHost(uri.Hostname())
	if uri.Scheme == "https" && !loopback {
		return true
	}
	if strings.EqualFold(os.Getenv("NODE_ENV"), "production") || !loopback {
		return false
	}
	if uri.Scheme != "http" && uri.Scheme != "https" {
		return false
	}
	if h.config.AllowLocalCheckout {
		return true
	}
	if origin := h.config.Redirects.Origin(); origin != "" {
		base, err := url.Parse(origin)
		if err == nil && isLoopbackHost(base.Hostname()) &&
			uri.Scheme == base.Scheme && strings.EqualFold(uri.Host, base.Host) {
			return true
		}
	}
	return false
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
