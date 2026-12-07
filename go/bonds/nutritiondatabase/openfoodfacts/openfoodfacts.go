// Package openfoodfacts normalizes the Open Food Facts product and search API.
package openfoodfacts

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/nutritiondatabase"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL = "https://world.openfoodfacts.org"
	RateLimited    = "RATE_LIMITED"
	productFields  = "code,_id,product_name,product_name_en,brands,image_front_url,image_url,ingredients_text,ingredients_text_en,serving_size,serving_quantity,product_quantity_unit,quantity,nutriments"
)

var (
	ErrInput       = errors.New("open-food-facts: invalid product id or search")
	ErrUpstream    = errors.New("open-food-facts: upstream request failed")
	ErrRateLimited = errors.New("open-food-facts: upstream rate limit")
	productID      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
)

type RateLimitError struct {
	Code              string
	RetryAfterSeconds *int
}

func (*RateLimitError) Error() string { return ErrRateLimited.Error() }
func (*RateLimitError) Unwrap() error { return ErrRateLimited }

type Config struct {
	BaseURL   string
	UserAgent string
	Timeout   time.Duration
	HTTP      httpclient.Client
	Clock     func() time.Time
}

type Provider struct {
	wire      vendorwire.Transport
	userAgent string
	now       func() time.Time
}

var _ nutritiondatabase.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("OPEN_FOOD_FACTS_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = DefaultBaseURL
	}
	if config.UserAgent == "" {
		config.UserAgent = os.Getenv("OPEN_FOOD_FACTS_USER_AGENT")
	}
	if config.UserAgent == "" {
		config.UserAgent = "OpenFoodFactsClient/1.0"
	}
	if strings.ContainsAny(config.UserAgent, "\x00\r\n") {
		return nil, ErrInput
	}
	if config.HTTP == nil {
		var err error
		config.HTTP, err = nethttp.New(nethttp.Config{
			BaseURL: config.BaseURL, Timeout: config.Timeout, MaxResponseBytes: 8 << 20,
		})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(config.BaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, err
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{wire: wire, userAgent: config.UserAgent, now: config.Clock}, nil
}

func fetch[T any](ctx context.Context, p *Provider, path string, query url.Values) (T, error) {
	result, header, err := vendorwire.Read[T](ctx, p.wire, path, query,
		http.Header{"User-Agent": {p.userAgent}}, ErrUpstream, ErrRateLimited)
	if errors.Is(err, ErrRateLimited) {
		retry := &RateLimitError{Code: RateLimited}
		if delay := vendorwire.RetryAfter(header.Get("Retry-After"), p.now()); delay != nil {
			seconds := int(*delay / time.Second)
			if *delay%time.Second != 0 {
				seconds++
			}
			retry.RetryAfterSeconds = &seconds
		}
		return result, retry
	}
	return result, err
}

func (p *Provider) SearchFood(ctx context.Context, query string, options nutritiondatabase.SearchOptions) ([]nutritiondatabase.FoodNutrition, error) {
	if strings.TrimSpace(query) == "" || len(query) > 4096 || options.Limit < 0 || options.Page < 0 {
		return nil, ErrInput
	}
	if options.Limit == 0 {
		options.Limit = 20
	}
	if options.Page == 0 {
		options.Page = 1
	}
	values := url.Values{"search_terms": {query}, "json": {"1"}, "fields": {productFields},
		"page": {strconv.Itoa(options.Page)}, "page_size": {strconv.Itoa(min(100, options.Limit))}}
	response, err := fetch[struct {
		Products []product `json:"products"`
	}](ctx, p, "/cgi/search.pl", values)
	if err != nil {
		return nil, err
	}
	result := make([]nutritiondatabase.FoodNutrition, 0, len(response.Products))
	for _, item := range response.Products {
		result = append(result, item.normalize())
	}
	return result, nil
}

func (p *Provider) lookup(ctx context.Context, id string) (*nutritiondatabase.FoodNutrition, error) {
	if !productID.MatchString(id) {
		return nil, ErrInput
	}
	result, err := fetch[struct {
		Status  int      `json:"status"`
		Product *product `json:"product"`
	}](ctx, p, "/api/v2/product/"+id+".json", nil)
	if err != nil {
		var failure *vendorwire.Failure
		if errors.As(err, &failure) && failure.Status == http.StatusNotFound {
			return nil, nil
		}
		return nil, err
	}
	if result.Status != 1 || result.Product == nil {
		return nil, nil
	}
	product := result.Product.normalize()
	return &product, nil
}

func (p *Provider) GetFoodByBarcode(ctx context.Context, barcode nutritiondatabase.Barcode) (*nutritiondatabase.FoodNutrition, error) {
	return p.lookup(ctx, string(barcode))
}

func (p *Provider) GetFood(ctx context.Context, id nutritiondatabase.FoodID) (*nutritiondatabase.FoodNutrition, error) {
	return p.lookup(ctx, string(id))
}
