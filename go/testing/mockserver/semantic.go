package mockserver

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// SemanticRule supplies a fixture value for matching field names.
type SemanticRule struct {
	Pattern  *regexp.Regexp
	Generate func(random func() float64, index int) any
}

func rule(pattern string, generate func(func() float64, int) any) SemanticRule {
	return SemanticRule{Pattern: regexp.MustCompile(pattern), Generate: generate}
}

func pickString(random func() float64, values []string) string {
	value, _ := SeededPick(random, values)
	return value
}

func poolRule(pattern string, values []string) SemanticRule {
	return rule(pattern, func(random func() float64, _ int) any { return pickString(random, values) })
}

func dollarsRule(pattern string, min, max float64) SemanticRule {
	return rule(pattern, func(random func() float64, _ int) any { return SeededDollars(random, min, max) })
}

func integerRule(pattern string, min, max int) SemanticRule {
	return rule(pattern, func(random func() float64, _ int) any { return SeededInt(random, min, max) })
}

func constantRule(pattern string, value any) SemanticRule {
	return rule(pattern, func(func() float64, int) any { return value })
}

const fixtureISO = "2006-01-02T15:04:05.000Z"

var defaultSemanticRules = []SemanticRule{
	rule(`^id$|_id$`, func(random func() float64, _ int) any { return SeededUUID(random) }),
	poolRule(`(?i)^first_?name$`, fixtureFirstNames),
	poolRule(`(?i)^last_?name$`, fixtureLastNames),
	rule(`(?i)^name$|^display_?name$|^full_?name$`, func(random func() float64, _ int) any {
		return pickString(random, fixtureFirstNames) + " " + pickString(random, fixtureLastNames)
	}),
	poolRule(`(?i)^title$`, fixtureReviewTitles),
	rule(`(?i)^email$|_email$`, func(random func() float64, _ int) any {
		name := strings.ToLower(pickString(random, fixtureFirstNames) + "." + pickString(random, fixtureLastNames))
		return "go-" + name + "@" + pickString(random, fixtureEmailDomains)
	}),
	dollarsRule(`(?i)^(amount|price|balance|total|subtotal)$`, 1, 5000),
	dollarsRule(`(?i)^(target_amount|initial_balance)$`, 1000, 50000),
	dollarsRule(`(?i)^(current_amount|spent)$`, 0, 20000),
	dollarsRule(`(?i)^tax$`, 0, 500),
	constantRule(`(?i)^currency$`, "USD"),
	poolRule(`(?i)^description$`, fixtureMerchantNames),
	poolRule(`(?i)^(body|content|text)$`, []string{
		"Really impressed with the quality and attention to detail.", "Works exactly as described. Would buy again.",
		"Good value for the price. Shipping was fast too.", "This has become an essential part of my daily routine.",
		"The materials feel premium and durable.",
	}),
	poolRule(`(?i)^notes$`, fixtureNotes),
	poolRule(`(?i)^reason$`, []string{"adjustment", "restock", "return", "initial", "correction"}),
	poolRule(`(?i)^(category|category_name)$`, fixtureCategoryNames),
	poolRule(`(?i)^institution$`, fixtureInstitutionNames),
	poolRule(`(?i)^type$`, []string{"checking", "savings", "credit", "investment"}),
	constantRule(`(?i)^status$`, "active"),
	rule(`(?i)^(created_at|updated_at|date)$`, func(random func() float64, _ int) any { return SeededRecentDate(random, 90).Format(fixtureISO) }),
	rule(`(?i)^target_date$`, func(random func() float64, _ int) any { return SeededFutureDate(random, 365).Format(fixtureISO) }),
	rule(`(?i)^(featured|is_active|enabled)$`, func(random func() float64, _ int) any { return random() > 0.5 }),
	dollarsRule(`(?i)(revenue|earnings|sales|spend|spent|cost|payout|mrr|arr)$`, 500, 250000),
	integerRule(`(?i)^(total|num|count)[A-Z]|(posts|views|comments|claps|likes|followers|following|members|users|orders|visitors|sessions|clicks|impressions|downloads|subscribers|projects|tasks|messages|notifications|reviews|bookings|files|items|count)$`, 12, 8400),
	integerRule(`(?i)(streak|streakdays|activedays|windowdays|days|weeks|months)$`, 1, 30),
	integerRule(`(?i)words`, 800, 42000),
	integerRule(`(?i)(rate|percent|percentage|ratio|growth|change|completion|progress|score)$`, 1, 98),
	integerRule(`(?i)^(avg|average|mean)|(_avg|average|readtime|duration)$`, 1, 60),
	integerRule(`(?i)^(quantity|count|available|reserved)$`, 0, 100),
	integerRule(`(?i)^rating$`, 3, 5),
	integerRule(`(?i)^month$`, 1, 12),
	constantRule(`(?i)^year$`, 2026),
	integerRule(`(?i)^total_sold$`, 10, 500),
	constantRule(`(?i)^page$`, 1),
	constantRule(`(?i)^limit$`, 20),
	poolRule(`(?i)^color$`, fixtureColors),
	poolRule(`(?i)^icon$`, fixtureIcons),
	poolRule(`(?i)^sku$`, fixtureSkus),
	rule(`(?i)^tags$`, func(random func() float64, _ int) any {
		tags := make([]string, SeededInt(random, 1, 3))
		for i := range tags {
			tags[i] = pickString(random, fixtureTags)
		}
		return tags
	}),
	rule(`(?i)^(line1|address_line_?1|street)$`, func(random func() float64, _ int) any {
		return fmt.Sprintf("%d %s", SeededInt(random, 100, 9999), pickString(random, fixtureStreetNames))
	}),
	rule(`(?i)^(line2|address_line_?2)$`, func(random func() float64, _ int) any {
		if random() > 0.6 {
			return fmt.Sprintf("Apt %d", SeededInt(random, 1, 400))
		}
		return ""
	}),
	poolRule(`(?i)^city$`, fixtureCities),
	poolRule(`(?i)^(state|province)$`, fixtureStates),
	rule(`(?i)^(postal_?code|zip_?code|zip)$`, func(random func() float64, _ int) any { return strconv.Itoa(SeededInt(random, 10000, 99999)) }),
	poolRule(`(?i)^country$`, fixtureCountries),
	rule(`(?i)^(image|image_url|avatar|thumbnail)$`, func(_ func() float64, index int) any {
		return fmt.Sprintf("https://picsum.photos/seed/%d/400/400", index)
	}),
	rule(`(?i)^(images|thumbnails)$`, func(_ func() float64, index int) any {
		return []string{fmt.Sprintf("https://picsum.photos/seed/%d/400/400", index)}
	}),
	rule(`(?i)^(url|link)$`, func(_ func() float64, index int) any { return fmt.Sprintf("https://example.com/item/%d", index) }),
	rule(`(?i)^account_number$`, func(random func() float64, _ int) any { return fmt.Sprintf("****%d", SeededInt(random, 1000, 9999)) }),
	rule(`(?i)^payment_method_id$`, func(random func() float64, _ int) any {
		return "pm_" + strings.ReplaceAll(SeededUUID(random), "-", "")[:24]
	}),
	rule(`(?i)^product_name$`, func(random func() float64, _ int) any {
		return pickString(random, fixtureProductAdjectives) + " " + pickString(random, fixtureProductNouns)
	}),
	constantRule(`(?i)^variants$`, []any{}),
}

// SemanticValue applies the first matching rule. Nil rules select the standard fixture rules.
func SemanticValue(field string, random func() float64, index int, rules []SemanticRule) (any, bool) {
	if rules == nil {
		rules = defaultSemanticRules
	}
	for _, entry := range rules {
		if entry.Pattern != nil && entry.Generate != nil && entry.Pattern.MatchString(field) {
			return entry.Generate(random, index), true
		}
	}
	return nil, false
}
