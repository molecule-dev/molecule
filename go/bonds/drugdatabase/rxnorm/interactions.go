package rxnorm

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/drugdatabase"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func severity(value string) drugdatabase.Severity {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "high", "severe", "contraindicated":
		return drugdatabase.High
	case "moderate", "medium":
		return drugdatabase.Moderate
	case "low", "minor":
		return drugdatabase.Low
	default:
		return drugdatabase.Unknown
	}
}

type interactionPair struct {
	Description string `json:"description"`
	Severity    string `json:"severity"`
	Concepts    []struct {
		Concept concept `json:"minConceptItem"`
	} `json:"interactionConcept"`
}

type interactionType struct {
	Concepts []concept         `json:"minConcept"`
	Pairs    []interactionPair `json:"interactionPair"`
}

type interactionGroup struct {
	Source  string            `json:"sourceName"`
	Entries []interactionType `json:"fullInteractionType"`
}

func conceptIDs(concepts []concept) []drugdatabase.DrugID {
	var out []drugdatabase.DrugID
	for _, concept := range concepts {
		if rxcui.MatchString(string(concept.ID)) {
			out = append(out, concept.ID)
		}
	}
	return out
}

func (group interactionGroup) normalized() []drugdatabase.DrugInteraction {
	var out []drugdatabase.DrugInteraction
	for _, entry := range group.Entries {
		fallback := conceptIDs(entry.Concepts)
		for _, pair := range entry.Pairs {
			var involved []concept
			for _, named := range pair.Concepts {
				involved = append(involved, named.Concept)
			}
			ids := conceptIDs(involved)
			if len(ids) < 2 {
				ids = fallback
			}
			if len(ids) < 2 {
				continue
			}
			sources := []string{}
			if group.Source != "" {
				sources = append(sources, group.Source)
			}
			out = append(out, drugdatabase.DrugInteraction{DrugIDs: ids, Severity: severity(pair.Severity), Description: pair.Description, Sources: sources})
		}
	}
	return out
}

func (p *Provider) CheckInteractions(ctx context.Context, ids []drugdatabase.DrugID) ([]drugdatabase.DrugInteraction, error) {
	if len(ids) < 2 {
		return []drugdatabase.DrugInteraction{}, ctx.Err()
	}
	parameters := make([]string, 0, len(ids))
	for _, id := range ids {
		if !rxcui.MatchString(string(id)) {
			return nil, ErrInput
		}
		parameters = append(parameters, string(id))
	}
	result, err := fetch[struct {
		Groups []interactionGroup `json:"fullInteractionTypeGroup"`
	}](ctx, p, "/interaction/list.json", url.Values{"rxcuis": {strings.Join(parameters, " ")}})
	if err != nil {
		var failure *vendorwire.Failure
		if errors.As(err, &failure) && (failure.Status == http.StatusNotFound || failure.Status == http.StatusGone ||
			failure.Status == http.StatusServiceUnavailable) {
			return []drugdatabase.DrugInteraction{}, nil
		}
		return nil, err
	}
	out := []drugdatabase.DrugInteraction{}
	for _, group := range result.Groups {
		out = append(out, group.normalized()...)
	}
	return out, nil
}
