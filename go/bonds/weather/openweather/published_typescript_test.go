package openweather_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/weather/openweather"
	"github.com/molecule-dev/molecule/go/core/weather"
)

func TestOneCallMatchesPublishedTypeScript(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_OPENWEATHER_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_OPENWEATHER_NODE_DIR to the pinned npm fixture")
	}
	const key = "go-openweather-fixture"
	const prefix = "/data/3.0/onecall"
	var mu sync.Mutex
	var excludes []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		if request.Method != http.MethodGet || request.URL.Path != prefix || request.Header.Get("Accept") != "application/json" ||
			query.Get("lat") != "59.43" || query.Get("lon") != "24.75" || query.Get("units") != "metric" || query.Get("appid") != key {
			t.Error("unexpected One Call wire request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		exclude := query.Get("exclude")
		mu.Lock()
		excludes = append(excludes, exclude)
		mu.Unlock()
		const observation = `{"dt":1735776000,"temp":3.5,"feels_like":-1,"humidity":87,"wind_speed":2.5,"wind_deg":null,"wind_gust":5,"weather":[{"id":502}],"rain":{"1h":0.6},"snow":{"1h":0.2}}`
		const optional = `{"dt":1735779600,"temp":0,"feels_like":0,"humidity":0,"wind_speed":0,"wind_deg":0,"weather":[{}]}`
		w.Header().Set("Content-Type", "application/json")
		switch exclude {
		case "minutely,hourly,daily":
			_, _ = io.WriteString(w, `{"hourly":[`+observation+`]}`)
		case "current,minutely,hourly":
			_, _ = io.WriteString(w, `{"daily":[{"dt":1735776000,"temp":{"min":0,"max":5},"feels_like":{"morn":-4,"day":2,"eve":-1,"night":-3},"humidity":80,"wind_speed":5,"wind_deg":0,"weather":[{"id":615}],"rain":2,"snow":1},null]}`)
		case "current,minutely,daily":
			_, _ = io.WriteString(w, `{"hourly":[`+observation+`,null,`+optional+`]}`)
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	base := server.URL + "/data/3.0"
	ctx := t.Context()
	p, err := openweather.New(openweather.Config{APIKey: key, BaseURL: base, Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	type result struct {
		Current weather.Observation
		Daily   []weather.Daily
		Hourly  []weather.Observation
		Limited []weather.Observation
	}
	var native result
	location := weather.Location{Lat: 59.43, Lon: 24.75}
	if native.Current, err = p.Current(ctx, location); err != nil {
		t.Fatal(err)
	}
	if native.Daily, err = p.Forecast(ctx, location, 0); err != nil {
		t.Fatal(err)
	}
	if native.Hourly, err = p.Hourly(ctx, location, 0); err != nil {
		t.Fatal(err)
	}
	if native.Limited, err = p.Hourly(ctx, location, 2); err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedWeatherScript, base, key)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("published OpenWeather: %v\n%s", err, output)
	}
	var reference result
	if err := json.Unmarshal(output, &reference); err != nil || !reflect.DeepEqual(native, reference) {
		t.Fatalf("One Call weather differs from the published provider: %v\nnative: %+v\nTypeScript: %+v", err, native, reference)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(excludes) != 8 || !slices.Equal(excludes[:4], excludes[4:]) {
		t.Fatalf("One Call requests differed: %v", excludes)
	}
}

func TestOneCallRatesAndTimeoutRemainCredentialSafe(t *testing.T) {
	const key = "go-openweather-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Query().Get("lat") == "1" {
			<-request.Context().Done()
			return
		}
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, key)
	}))
	defer server.Close()
	p, err := openweather.New(openweather.Config{APIKey: key, BaseURL: server.URL, Timeout: 500 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Current(t.Context(), weather.Location{}); !errors.Is(err, weather.ErrRateLimit) || strings.Contains(err.Error(), key) {
		t.Fatalf("rate limit did not preserve its sanitized classification: %v", err)
	}
	if _, err := p.Current(t.Context(), weather.Location{Lat: 1}); err == nil || strings.Contains(err.Error(), key) {
		t.Fatalf("timeout did not preserve credential redaction: %v", err)
	}
}

const publishedWeatherScript = `
import { createProvider } from '@molecule/api-weather-openweather'
const [baseUrl, apiKey] = process.argv.slice(1)
const provider = createProvider({ baseUrl, apiKey, timeout: 1000 })
const site = { lat: 59.43, lon: 24.75 }
const result = {
  current: await provider.getCurrent(site),
  daily: await provider.getForecast(site),
  hourly: await provider.getHourly(site),
  limited: await provider.getHourly(site, 2),
}
process.stdout.write(JSON.stringify(result))
`
