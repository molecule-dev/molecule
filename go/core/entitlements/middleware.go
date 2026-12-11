package entitlements

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
)

const Unlimited int64 = -1

type LimitError struct {
	Error          string  `json:"error"`
	LimitType      string  `json:"limitType"`
	CurrentLimit   int64   `json:"currentLimit"`
	UpgradedLimit  *int64  `json:"upgradedLimit"`
	CurrentTier    string  `json:"currentTier"`
	UpgradeTier    *string `json:"upgradeTier"`
	RequiresSignup bool    `json:"requiresSignup"`
	RetryAfter     int64   `json:"retryAfter,omitempty"`
}

type LimitErrorOptions[Limits any] struct {
	LimitType            string
	Category             string
	CurrentLimit         int64
	ResolveUpgradedLimit func(Limits) int64
	RetryAfter           int64
	Message              *string
}

func BuildLimitError[Limits any](registry *Registry[Limits], options LimitErrorOptions[Limits]) (LimitError, error) {
	if registry == nil || options.LimitType == "" || options.Category == "" || options.CurrentLimit < Unlimited {
		return LimitError{}, errors.New("entitlements: invalid limit error options")
	}
	result := registry.LimitExceeded(options.LimitType, options.Category, options.CurrentLimit, options.ResolveUpgradedLimit, options.RetryAfter)
	if options.Message != nil {
		result.Error = *options.Message
	}
	return result, nil
}

type Subject func(*http.Request) string

type Gate[Limits any] struct {
	registry *Registry[Limits]
	cache    *PlanCache
	subject  Subject
}

func NewGate[Limits any](registry *Registry[Limits], cache *PlanCache, subject Subject) (*Gate[Limits], error) {
	if registry == nil || cache == nil || subject == nil {
		return nil, errors.New("entitlements: registry, plan cache and trusted subject resolver are required")
	}
	return &Gate[Limits]{registry: registry, cache: cache, subject: subject}, nil
}

func (g *Gate[Limits]) Tier(r *http.Request) (Tier[Limits], error) {
	state, err := g.cache.Resolve(r.Context(), g.subject(r))
	if err != nil {
		return g.registry.Default(), err
	}
	return g.registry.Find(state.PlanKey), nil
}

func (g *Gate[Limits]) RequireCategory(categories ...string) (func(http.Handler) http.Handler, error) {
	allowed := make(map[string]bool, len(categories))
	for _, category := range categories {
		if _, ok := g.registry.Rank(category); !ok {
			return nil, errors.New("entitlements: a required category is missing from the tier registry")
		}
		allowed[category] = true
	}
	if len(allowed) == 0 {
		return nil, errors.New("entitlements: a required category must be specified")
	}
	return g.wrap(func(w http.ResponseWriter, _ *http.Request, _ string, tier Tier[Limits]) bool {
		if allowed[tier.Category] {
			return true
		}
		writeJSON(w, http.StatusForbidden, g.registry.LimitExceeded("category", tier.Category, 0, nil, 0))
		return false
	}), nil
}

func (g *Gate[Limits]) RequireAtLeast(minimum string) (func(http.Handler) http.Handler, error) {
	minRank, ok := g.registry.Rank(minimum)
	if !ok {
		return nil, errors.New("entitlements: the minimum category is missing from the tier registry")
	}
	return g.wrap(func(w http.ResponseWriter, _ *http.Request, _ string, tier Tier[Limits]) bool {
		rank, ok := g.registry.Rank(tier.Category)
		if ok && rank >= minRank {
			return true
		}
		writeJSON(w, http.StatusForbidden, g.registry.LimitExceeded("categoryAtLeast", tier.Category, int64(rank), nil, 0))
		return false
	}), nil
}

type Admission struct {
	Allowed    bool
	RetryAfter int64
}

// Admit reserves usage atomically in the app's data store or shared limiter.
// A plain read-then-count check can allow parallel requests to exceed the cap.
type Admit func(r *http.Request, user string, limit int64) (Admission, error)

type Limit[Limits any] struct {
	Type   string
	Get    func(Limits) int64
	Admit  Admit
	Status int
}

func (g *Gate[Limits]) EnforceLimit(rule Limit[Limits]) (func(http.Handler) http.Handler, error) {
	if rule.Type == "" || rule.Get == nil || rule.Admit == nil {
		return nil, errors.New("entitlements: usage limits require a type, cap and atomic admission")
	}
	if rule.Status == 0 {
		rule.Status = http.StatusForbidden
	}
	if rule.Status != http.StatusForbidden && rule.Status != http.StatusTooManyRequests {
		return nil, errors.New("entitlements: invalid status for quota rejection")
	}
	for _, tier := range g.registry.All() {
		if rule.Get(tier.Limits) < Unlimited {
			return nil, errors.New("entitlements: a quota cap must be nonnegative or unlimited")
		}
	}
	return g.wrap(func(w http.ResponseWriter, r *http.Request, user string, tier Tier[Limits]) bool {
		cap := rule.Get(tier.Limits)
		if cap == Unlimited {
			return true
		}
		decision := Admission{}
		if cap > 0 {
			var err error
			decision, err = rule.Admit(r, user, cap)
			if err != nil {
				writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "The quota could not be checked."})
				return false
			}
		}
		if decision.Allowed {
			return true
		}
		if decision.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.FormatInt(decision.RetryAfter, 10))
		}
		writeJSON(w, rule.Status, g.registry.LimitExceeded(rule.Type, tier.Category, cap, rule.Get, decision.RetryAfter))
		return false
	}), nil
}

func (r *Registry[Limits]) LimitExceeded(kind, category string, limit int64, upgraded func(Limits) int64, retryAfter int64) LimitError {
	result := LimitError{LimitType: kind, CurrentTier: category, CurrentLimit: limit, RequiresSignup: category == "anonymous", RetryAfter: max(0, retryAfter)}
	if next, ok := r.Next(category); ok {
		result.UpgradeTier = &next
		if upgraded != nil {
			for _, tier := range r.tiers {
				if tier.Category == next {
					if value := upgraded(r.copy(tier).Limits); value >= 0 {
						result.UpgradedLimit = &value
					}
					break
				}
			}
		}
	}
	if result.RequiresSignup {
		result.Error = fmt.Sprintf("Limit reached (%d). Create a free account for more.", limit)
	} else {
		result.Error = fmt.Sprintf("Limit reached (%d). Upgrade your plan for more.", limit)
	}
	return result
}

func (g *Gate[Limits]) wrap(allowed func(http.ResponseWriter, *http.Request, string, Tier[Limits]) bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			user := g.subject(r)
			if user == "" {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Authentication required."})
				return
			}
			state, err := g.cache.Resolve(r.Context(), user)
			if err != nil {
				writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "The subscription tier could not be resolved."})
				return
			}
			if allowed(w, r, user, g.registry.Find(state.PlanKey)) {
				next.ServeHTTP(w, r)
			}
		})
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
