// Package rxnorm retrieves normalized drug data from the NIH RxNav API.
package rxnorm

import (
	"context"
	"errors"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/drugdatabase"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL = "https://rxnav.nlm.nih.gov/REST"
	source         = "rxnorm"
)

var (
	ErrInput    = errors.New("rxnorm: invalid query or RxCUI")
	ErrUpstream = errors.New("rxnorm: upstream request failed")
	rxcui       = regexp.MustCompile(`^[0-9]{1,20}$`)
)

type Config struct {
	BaseURL string
	Timeout time.Duration
	HTTP    httpclient.Client
}

type Provider struct{ wire vendorwire.Transport }

var _ drugdatabase.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("RXNORM_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = DefaultBaseURL
	}
	wire, err := vendorwire.New(config.BaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire}, nil
}

func fetch[T any](ctx context.Context, p *Provider, path string, query url.Values) (T, error) {
	results, _, err := vendorwire.Read[T](ctx, p.wire, path, query, nil, ErrUpstream, ErrUpstream)
	return results, err
}

type concept struct {
	ID   drugdatabase.DrugID `json:"rxcui"`
	Name string              `json:"name"`
	TTY  string              `json:"tty"`
}

type group struct {
	TTY      string    `json:"tty"`
	Concepts []concept `json:"conceptProperties"`
}

func (c concept) match() drugdatabase.DrugMatch {
	m := drugdatabase.DrugMatch{ID: c.ID, Name: c.Name, Source: source}
	if c.Name != "" {
		switch c.TTY {
		case "BN", "SBD", "SBDC", "SBDF", "SBDG":
			m.BrandName = &c.Name
		case "IN", "PIN", "MIN", "SCD", "SCDC", "SCDF", "SCDG":
			m.GenericName = &c.Name
		}
	}
	return m
}

func (p *Provider) SearchDrug(ctx context.Context, query string) ([]drugdatabase.DrugMatch, error) {
	if strings.TrimSpace(query) == "" {
		return []drugdatabase.DrugMatch{}, ctx.Err()
	}
	if len(query) > 4096 {
		return nil, ErrInput
	}
	response, err := fetch[struct {
		DrugGroup struct {
			Groups []group `json:"conceptGroup"`
		} `json:"drugGroup"`
	}](ctx, p, "/drugs.json", url.Values{"name": {query}})
	if err != nil {
		return nil, err
	}
	out := []drugdatabase.DrugMatch{}
	for _, group := range response.DrugGroup.Groups {
		for _, found := range group.Concepts {
			if rxcui.MatchString(string(found.ID)) {
				out = append(out, found.match())
			}
		}
	}
	return out, nil
}

func (p *Provider) GetDrug(ctx context.Context, id drugdatabase.DrugID) (*drugdatabase.DrugDetail, error) {
	if !rxcui.MatchString(string(id)) {
		return nil, ErrInput
	}
	base := "/rxcui/" + string(id)
	detail, err := fetch[struct {
		Properties concept `json:"properties"`
	}](ctx, p, base+"/properties.json", nil)
	if err != nil {
		return nil, err
	}
	if !rxcui.MatchString(string(detail.Properties.ID)) {
		return nil, nil
	}
	result := drugdatabase.DrugDetail{
		DrugMatch: detail.Properties.match(), DosageForms: []string{}, Ingredients: []drugdatabase.DrugIngredient{},
	}
	related, err := fetch[struct {
		Group struct {
			Groups []group `json:"conceptGroup"`
		} `json:"relatedGroup"`
	}](ctx, p, base+"/related.json", url.Values{"tty": {"IN SBD SCD DF BN"}})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return &result, nil
	}
	for _, group := range related.Group.Groups {
		for _, value := range group.Concepts {
			if value.Name == "" {
				continue
			}
			switch group.TTY {
			case "DF":
				result.DosageForms = append(result.DosageForms, value.Name)
			case "IN", "PIN", "MIN":
				if result.GenericName == nil {
					result.GenericName = &value.Name
				}
				entry := drugdatabase.DrugIngredient{Name: value.Name}
				if rxcui.MatchString(string(value.ID)) {
					entry.ID = &value.ID
				}
				result.Ingredients = append(result.Ingredients, entry)
			case "SCD":
				if result.GenericName == nil {
					result.GenericName = &value.Name
				}
			case "BN", "SBD":
				if result.BrandName == nil {
					result.BrandName = &value.Name
				}
			}
		}
	}
	return &result, nil
}

func (p *Provider) GetNDCs(ctx context.Context, id drugdatabase.DrugID) ([]string, error) {
	if !rxcui.MatchString(string(id)) {
		return nil, ErrInput
	}
	result, err := fetch[struct {
		Group struct {
			List struct {
				NDC []string `json:"ndc"`
			} `json:"ndcList"`
		} `json:"ndcGroup"`
	}](ctx, p, "/rxcui/"+string(id)+"/ndcs.json", nil)
	if err != nil {
		return nil, err
	}
	values := []string{}
	for _, value := range result.Group.List.NDC {
		if value != "" {
			values = append(values, value)
		}
	}
	return values, nil
}
