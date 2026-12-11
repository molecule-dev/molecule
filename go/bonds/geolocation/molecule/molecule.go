// Package molecule calls the hosted Molecule geocoding service.
package molecule

import (
	"context"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/geowire"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxAddressChars    = 300
	MaxLatitude        = 90
	MaxLongitude       = 180
)

type Config = hostedwire.Config
type ServiceError = hostedwire.ServiceError

type Provider struct{ service hostedwire.Client }

var _ geolocation.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	service, err := hostedwire.NewClient(config, 2<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{service: service}, nil
}

func (*Provider) Name() string       { return "molecule" }
func (*Provider) String() string     { return "Molecule geolocation provider" }
func (p *Provider) GoString() string { return p.String() }

func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: "MOLECULE_API_KEY", Required: &required, HelpURL: "https://www.molecule.dev", Example: "mk_...",
		Description: "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
	}}
}

func (p *Provider) Geocode(ctx context.Context, address string) ([]geolocation.Result, error) {
	if strings.TrimSpace(address) == "" {
		return nil, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	size := 0
	for _, char := range address {
		size += utf16.RuneLen(char)
		if size > MaxAddressChars {
			return nil, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
		}
	}
	return p.geocode(ctx, "/geocoding/geocode", struct {
		Address string `json:"address"`
	}{Address: address})
}

func (p *Provider) ReverseGeocode(ctx context.Context, point geolocation.Coordinates) ([]geolocation.Result, error) {
	if !geowire.Valid(point) {
		return nil, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	return p.geocode(ctx, "/geocoding/reverse", point)
}

func (p *Provider) geocode(ctx context.Context, path string, input any) ([]geolocation.Result, error) {
	results, err := hostedwire.Post[[]geolocation.Result](ctx, p.service, path, input)
	if err != nil {
		return nil, err
	}
	for _, result := range results {
		if !geowire.Valid(result.Coordinates) {
			return nil, &ServiceError{Status: http.StatusBadGateway}
		}
	}
	if results == nil {
		results = []geolocation.Result{}
	}
	return results, nil
}

func (*Provider) Distance(from, to geolocation.Coordinates, unit geolocation.DistanceUnit) (float64, error) {
	return geowire.Distance(from, to, unit)
}
