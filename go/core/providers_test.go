package core_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/cryptoprices"
	"github.com/molecule-dev/molecule/go/core/equityprices"
	"github.com/molecule-dev/molecule/go/core/fxrates"
	"github.com/molecule-dev/molecule/go/core/weather"
	"github.com/molecule-dev/molecule/go/core/websearch"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type referenceRates struct{}

func (referenceRates) Daily(_ context.Context, options fxrates.Options) (fxrates.DailyRates, error) {
	return fxrates.DailyRates{Pivot: "EUR", AsOf: options.AsOf, Rates: map[string]float64{"EUR": 1, "USD": 1.25}}, nil
}

func (referenceRates) Currencies(context.Context) ([]string, error) {
	return []string{"EUR", "USD"}, nil
}

func TestFXRateProviderContract(t *testing.T) {
	var registry bond.Registry
	if _, err := fxrates.GetRate(t.Context(), &registry, "EUR", "USD", fxrates.Options{}); !errors.Is(err, fxrates.ErrUnbonded) {
		t.Fatalf("missing FX provider did not produce a typed configuration error: %v", err)
	}
	provider, err := fxrates.New(referenceRates{})
	if err != nil {
		t.Fatal(err)
	}
	if err = fxrates.SetProvider(&registry, provider); err != nil || !fxrates.HasProvider(&registry) {
		t.Fatalf("could not bond the FX provider: %v", err)
	}
	options := fxrates.Options{AsOf: time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)}
	if got, err := fxrates.GetRate(t.Context(), &registry, "EUR", "USD", options); err != nil || got != 1.25 {
		t.Fatalf("FX rate did not use the bonded provider: %v", err)
	}
	if got, err := fxrates.GetDailyRates(t.Context(), &registry, options); err != nil || !got.AsOf.Equal(options.AsOf) || got.Pivot != "EUR" {
		t.Fatalf("FX snapshot lost its historical date or pivot: %v", err)
	}
	if got, err := fxrates.Convert(t.Context(), &registry, 120, "EUR", "USD", options); err != nil || got != 150 {
		t.Fatalf("FX minor-unit conversion did not delegate: %v", err)
	}
	if got, err := fxrates.ListSupportedCurrencies(t.Context(), &registry); err != nil || len(got) != 2 || got[1] != "USD" {
		t.Fatalf("FX supported currencies did not follow provider order: %v", err)
	}
}

type metricWeather struct{}

func (metricWeather) Current(_ context.Context, location weather.Location) (weather.Observation, error) {
	return weather.Observation{TemperatureC: location.Lat, Summary: location.Timezone}, nil
}

func (metricWeather) Forecast(_ context.Context, _ weather.Location, days int) ([]weather.Daily, error) {
	return []weather.Daily{{TemperatureMaxC: float64(days)}}, nil
}

func (metricWeather) Hourly(_ context.Context, _ weather.Location, hours int) ([]weather.Observation, error) {
	return []weather.Observation{{PrecipitationMm: float64(hours)}}, nil
}

func TestWeatherProviderContract(t *testing.T) {
	var registry bond.Registry
	location := weather.Location{Lat: 59, Lon: 24, Timezone: "Europe/Tallinn"}
	if _, err := weather.GetCurrent(t.Context(), &registry, location); !errors.Is(err, weather.ErrUnbonded) {
		t.Fatalf("missing weather provider did not report a configuration error: %v", err)
	}
	if err := weather.SetProvider(&registry, metricWeather{}); err != nil || !weather.HasProvider(&registry) {
		t.Fatalf("could not bond the weather provider: %v", err)
	}
	if got, err := weather.GetCurrent(t.Context(), &registry, location); err != nil || got.TemperatureC != location.Lat || got.Summary != location.Timezone {
		t.Fatalf("weather request lost its location or timezone: %v", err)
	}
	if got, err := weather.GetForecast(t.Context(), &registry, location, 8); err != nil || len(got) != 1 || got[0].TemperatureMaxC != 8 {
		t.Fatalf("daily weather request lost its day count: %v", err)
	}
	if got, err := weather.GetHourly(t.Context(), &registry, location, 16); err != nil || len(got) != 1 || got[0].PrecipitationMm != 16 {
		t.Fatalf("hourly weather request lost its hour count: %v", err)
	}
}

type marketPrices struct{}

func (marketPrices) List(_ context.Context, options cryptoprices.ListOptions) ([]cryptoprices.MarketRow, error) {
	return []cryptoprices.MarketRow{{Quote: cryptoprices.Quote{VSCurrency: options.VSCurrency, Price: float64(options.Page)}}}, nil
}

func (marketPrices) Quote(_ context.Context, id, currency string) (cryptoprices.Quote, error) {
	return cryptoprices.Quote{ID: id, VSCurrency: currency}, nil
}

func (marketPrices) Historical(_ context.Context, _ string, days int, _ string) ([]cryptoprices.Point, error) {
	return []cryptoprices.Point{{Price: float64(days)}}, nil
}

func (marketPrices) Symbols(context.Context) ([]string, error) { return []string{"go-coin"}, nil }

func (marketPrices) Stats(_ context.Context, id, currency string) (cryptoprices.Stats, error) {
	return cryptoprices.Stats{Quote: cryptoprices.Quote{ID: id, VSCurrency: currency}}, nil
}

func TestCryptoPriceProviderContract(t *testing.T) {
	var registry bond.Registry
	if _, err := cryptoprices.GetPrice(t.Context(), &registry, "go-coin", "usd"); !errors.Is(err, cryptoprices.ErrUnbonded) {
		t.Fatalf("missing market provider was not reported: %v", err)
	}
	if err := cryptoprices.SetProvider(&registry, marketPrices{}); err != nil || !cryptoprices.HasProvider(&registry) {
		t.Fatalf("could not bond the market provider: %v", err)
	}
	if got, err := cryptoprices.ListCoins(t.Context(), &registry, cryptoprices.ListOptions{VSCurrency: "eur", Page: 3}); err != nil || len(got) != 1 || got[0].VSCurrency != "eur" || got[0].Price != 3 {
		t.Fatalf("market listing lost pagination or currency options: %v", err)
	}
	if got, err := cryptoprices.GetPrice(t.Context(), &registry, "go-coin", "eur"); err != nil || got.ID != "go-coin" || got.VSCurrency != "eur" {
		t.Fatalf("market quote lost the coin or currency: %v", err)
	}
	if got, err := cryptoprices.GetHistorical(t.Context(), &registry, "go-coin", 9, "eur"); err != nil || len(got) != 1 || got[0].Price != 9 {
		t.Fatalf("market history lost its day range: %v", err)
	}
	if got, err := cryptoprices.ListSupportedSymbols(t.Context(), &registry); err != nil || len(got) != 1 || got[0] != "go-coin" {
		t.Fatalf("market symbols were not returned: %v", err)
	}
	if got, err := cryptoprices.GetMarketStats(t.Context(), &registry, "go-coin", "eur"); err != nil || got.ID != "go-coin" || got.VSCurrency != "eur" {
		t.Fatalf("market stats lost their coin or currency: %v", err)
	}
}

type securities struct{}

func (securities) Quote(_ context.Context, symbol string) (equityprices.Quote, error) {
	return equityprices.Quote{Symbol: symbol}, nil
}

func (securities) Historical(_ context.Context, _ string, period equityprices.Range) ([]equityprices.Bar, error) {
	if period != equityprices.Quarter {
		return nil, equityprices.ErrUnsupportedRange
	}
	return []equityprices.Bar{{Close: 1.5}}, nil
}

func (securities) Fundamentals(_ context.Context, symbol string) (equityprices.Fundamentals, error) {
	return equityprices.Fundamentals{Symbol: symbol}, nil
}

func (securities) Search(_ context.Context, query string) ([]equityprices.Match, error) {
	return []equityprices.Match{{Name: query}}, nil
}

func (securities) Exchanges(context.Context) ([]string, error) { return []string{"go-exchange"}, nil }

func TestEquityPriceProviderContract(t *testing.T) {
	var registry bond.Registry
	if _, err := equityprices.GetQuote(t.Context(), &registry, "GO"); !errors.Is(err, equityprices.ErrUnbonded) {
		t.Fatalf("missing equity provider was not reported: %v", err)
	}
	if err := equityprices.SetProvider(&registry, securities{}); err != nil || !equityprices.HasProvider(&registry) {
		t.Fatalf("could not bond the equity provider: %v", err)
	}
	if got, err := equityprices.GetQuote(t.Context(), &registry, "GO"); err != nil || got.Symbol != "GO" {
		t.Fatalf("equity quote lost the symbol: %v", err)
	}
	if got, err := equityprices.GetHistorical(t.Context(), &registry, "GO", equityprices.Quarter); err != nil || len(got) != 1 || got[0].Close != 1.5 {
		t.Fatalf("equity history lost the selected range: %v", err)
	}
	if _, err := equityprices.GetHistorical(t.Context(), &registry, "GO", equityprices.Max); !errors.Is(err, equityprices.ErrUnsupportedRange) {
		t.Fatalf("equity provider error was not preserved: %v", err)
	}
	if got, err := equityprices.GetFundamentals(t.Context(), &registry, "GO"); err != nil || got.Symbol != "GO" {
		t.Fatalf("equity fundamentals lost the symbol: %v", err)
	}
	if got, err := equityprices.SearchSymbol(t.Context(), &registry, "go-market"); err != nil || len(got) != 1 || got[0].Name != "go-market" {
		t.Fatalf("equity search lost the query: %v", err)
	}
	if got, err := equityprices.ListSupportedExchanges(t.Context(), &registry); err != nil || len(got) != 1 || got[0] != "go-exchange" {
		t.Fatalf("equity exchanges were not returned: %v", err)
	}
}

type searchProvider string

func (name searchProvider) Name() string { return string(name) }

func (searchProvider) Search(_ context.Context, query string, _ websearch.Options) (websearch.Result, error) {
	return websearch.Result{Query: query}, nil
}

func TestWebSearchProviderContract(t *testing.T) {
	var registry, unrelated bond.Registry
	if _, found := websearch.GetProvider(nil); found || websearch.HasProvider(&registry) {
		t.Fatal("optional search lookup returned a provider where none was bonded")
	}
	if _, err := websearch.RequireProvider(&registry); !errors.Is(err, websearch.ErrUnbonded) {
		t.Fatalf("required search lookup did not report a configuration error: %v", err)
	}
	for _, name := range []searchProvider{"go-first", "go-replacement"} {
		if err := websearch.SetProvider(&registry, name); err != nil {
			t.Fatal(err)
		}
		if provider, err := websearch.RequireProvider(&registry); err != nil || provider.Name() != name.Name() {
			t.Fatalf("search lookup returned the wrong registered provider: %v", err)
		}
	}
	if !websearch.HasProvider(&registry) || websearch.HasProvider(&unrelated) {
		t.Fatal("search registration changed another application's registry")
	}
}
