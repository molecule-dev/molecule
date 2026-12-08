package aimodels

import (
	"slices"
	"time"
)

type TokenRates struct {
	InputPrice      float64 `json:"inputPricePerMTok"`
	OutputPrice     float64 `json:"outputPricePerMTok"`
	CacheReadPrice  float64 `json:"cacheReadPricePerMTok"`
	CacheWritePrice float64 `json:"cacheWritePricePerMTok"`
}

type RegionRates struct {
	InputPrice      float64  `json:"inputPricePerMTok"`
	OutputPrice     float64  `json:"outputPricePerMTok"`
	CacheReadPrice  *float64 `json:"cacheReadPricePerMTok,omitempty"`
	CacheWritePrice *float64 `json:"cacheWritePricePerMTok,omitempty"`
}

type PeakWindow struct {
	Start int   `json:"startMinuteUtc"`
	End   int   `json:"endMinuteUtc"`
	Days  []int `json:"daysOfWeekUtc,omitempty"`
}

type PeakPricing struct {
	Multiplier    float64      `json:"multiplier"`
	Windows       []PeakWindow `json:"windows"`
	ExcludedDates []string     `json:"excludedDatesUtc,omitempty"`
	Rule          *PricingRule `json:"rule,omitempty"`
}

type PricingRule struct {
	URL  string `json:"url"`
	Text string `json:"text"`
}

type LongContextPricing struct {
	AboveInputTokens int `json:"aboveInputTokens"`
	TokenRates
}

type ScheduledPricing struct {
	EffectiveFrom string `json:"effectiveFrom"`
	TokenRates
	Peak        *PeakPricing        `json:"peakPricing,omitempty"`
	LongContext *LongContextPricing `json:"longContextPricing,omitempty"`
	Source      string              `json:"source,omitempty"`
}

type Model struct {
	ID                       string                 `json:"id"`
	Provider                 string                 `json:"provider"`
	Label                    string                 `json:"label"`
	Description              string                 `json:"description"`
	ContextWindow            int                    `json:"contextWindow"`
	MaxOutputTokens          int                    `json:"maxOutputTokens"`
	SupportsThinking         bool                   `json:"supportsThinking"`
	ThinkingBudgetTokens     int                    `json:"thinkingBudgetTokens"`
	ThinkingConfigurable     bool                   `json:"thinkingConfigurable"`
	SupportedEffortLevels    []string               `json:"supportedEffortLevels,omitempty"`
	DefaultEffortLevel       string                 `json:"defaultEffortLevel,omitempty"`
	EffortBudgetTokens       map[string]int         `json:"effortBudgetTokens,omitempty"`
	SupportsVision           bool                   `json:"supportsVision"`
	SupportsPromptCaching    bool                   `json:"supportsPromptCaching"`
	SupportsTools            bool                   `json:"supportsTools"`
	ToolsRequireReasoningOff *bool                  `json:"toolsRequireReasoningOff,omitempty"`
	RejectsForcedToolChoice  *bool                  `json:"rejectsForcedToolChoice,omitempty"`
	RejectsTemperature       *bool                  `json:"rejectsTemperature,omitempty"`
	WebSearchToolType        string                 `json:"webSearchToolType,omitempty"`
	WebSearchPricePer1K      *float64               `json:"webSearchPricePer1k,omitempty"`
	CodeExecutionToolType    string                 `json:"codeExecutionToolType,omitempty"`
	WebFetchToolType         string                 `json:"webFetchToolType,omitempty"`
	FreeTier                 *bool                  `json:"freeTier,omitempty"`
	FreeTierRegions          []string               `json:"freeTierRegions,omitempty"`
	Regions                  []string               `json:"regions,omitempty"`
	RegionPrices             map[string]RegionRates `json:"regionPricing,omitempty"`
	TokenRates
	Peak            *PeakPricing        `json:"peakPricing,omitempty"`
	LongContext     *LongContextPricing `json:"longContextPricing,omitempty"`
	Scheduled       *ScheduledPricing   `json:"scheduledPricing,omitempty"`
	FastPricing     *TokenRates         `json:"fastPricing,omitempty"`
	KnowledgeCutoff string              `json:"knowledgeCutoff"`
	DeprecatedAt    string              `json:"deprecatedAt,omitempty"`
	Disabled        bool                `json:"disabled,omitempty"`
	SupersededBy    string              `json:"supersededBy,omitempty"`
}

type ModeModelDefaults struct {
	Plan    string `json:"plan"`
	Execute string `json:"execute"`
	Commit  string `json:"commit"`
	Compact string `json:"compact"`
}

func (m Model) Selectable() bool { return !m.Disabled && m.SupersededBy == "" }

func (m Model) scheduleApplies(at time.Time) bool {
	if m.Scheduled == nil {
		return false
	}
	date, err := time.Parse(time.RFC3339Nano, m.Scheduled.EffectiveFrom)
	if err != nil {
		date, err = time.Parse(time.DateOnly, m.Scheduled.EffectiveFrom)
	}
	return err == nil && !at.Before(date)
}

func (m Model) EffectiveBaseRates(at time.Time) TokenRates {
	if m.scheduleApplies(at) {
		return m.Scheduled.TokenRates
	}
	return m.TokenRates
}

func (m Model) EffectivePeakPricing(at time.Time) *PeakPricing {
	if m.scheduleApplies(at) && m.Scheduled.Peak != nil {
		return m.Scheduled.Peak
	}
	return m.Peak
}

func (m Model) EffectiveLongContextPricing(at time.Time) *LongContextPricing {
	if m.scheduleApplies(at) && m.Scheduled.LongContext != nil {
		return m.Scheduled.LongContext
	}
	return m.LongContext
}

func (m Model) EffectiveRegion(requested string) string {
	if requested != "" && slices.Contains(m.Regions, requested) {
		return requested
	}
	if len(m.Regions) != 0 && m.Regions[0] != "" {
		return m.Regions[0]
	}
	return "us"
}

func (m Model) RegionRates(requested string, at time.Time, promptTokens int) TokenRates {
	if override, ok := m.RegionPrices[m.EffectiveRegion(requested)]; ok {
		rates := TokenRates{InputPrice: override.InputPrice, OutputPrice: override.OutputPrice,
			CacheReadPrice: override.InputPrice, CacheWritePrice: override.InputPrice}
		if override.CacheReadPrice != nil {
			rates.CacheReadPrice = *override.CacheReadPrice
		}
		if override.CacheWritePrice != nil {
			rates.CacheWritePrice = *override.CacheWritePrice
		}
		return rates
	}
	if band := m.EffectiveLongContextPricing(at); band != nil && promptTokens > band.AboveInputTokens {
		return band.TokenRates
	}
	return m.EffectiveBaseRates(at)
}

func (m Model) PriceMultiplierAt(at time.Time, requestedRegion string) float64 {
	if _, override := m.RegionPrices[m.EffectiveRegion(requestedRegion)]; override {
		return 1
	}
	peak := m.EffectivePeakPricing(at)
	if peak == nil {
		return 1
	}
	utc := at.UTC()
	minute := utc.Hour()*60 + utc.Minute()
	for _, window := range peak.Windows {
		wraps := window.Start > window.End
		inWindow := minute >= window.Start && minute < window.End
		if wraps {
			inWindow = minute >= window.Start || minute < window.End
		}
		if !inWindow {
			continue
		}
		started := utc
		if wraps && minute < window.End {
			started = started.AddDate(0, 0, -1)
		}
		if len(window.Days) > 0 && !slices.Contains(window.Days, int(started.Weekday())) ||
			slices.Contains(peak.ExcludedDates, started.Format(time.DateOnly)) {
			continue
		}
		return peak.Multiplier
	}
	return 1
}
