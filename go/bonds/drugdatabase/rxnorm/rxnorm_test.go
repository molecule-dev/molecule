package rxnorm

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/drugdatabase"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestRxNormDrugLookupAndRegistry(t *testing.T) {
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != http.MethodGet || r.Header.Get("Accept") != "application/json" {
			t.Error("RxNorm call did not ask for a JSON GET")
		}
		switch r.URL.Path {
		case "/REST/drugs.json":
			if r.URL.Query().Get("name") != "Go fixture drug" {
				t.Error("RxNorm search changed the query")
			}
			_, _ = w.Write([]byte(`{"drugGroup":{"conceptGroup":[
				{"tty":"BN","conceptProperties":[{"rxcui":"101","name":"Go Branded","tty":"BN"}]},
				{"tty":"IN","conceptProperties":[{"rxcui":"102","name":"Go Generic","tty":"IN"}]},
				{"tty":"DF","conceptProperties":[{"rxcui":"103","name":"Go Other","tty":"DF"}]}
			]}}`))
		case "/REST/rxcui/101/properties.json":
			_, _ = w.Write([]byte(`{"properties":{"rxcui":"101","name":"Go Branded","tty":"SBD"}}`))
		case "/REST/rxcui/101/related.json":
			if r.URL.Query().Get("tty") != "IN SBD SCD DF BN" {
				t.Error("related concepts did not include identity and forms")
			}
			_, _ = w.Write([]byte(`{"relatedGroup":{"conceptGroup":[
				{"tty":"IN","conceptProperties":[{"rxcui":"102","name":"Go Generic"},{"name":"Go Other Ingredient"}]},
				{"tty":"DF","conceptProperties":[{"rxcui":"301","name":"Go Oral Tablet"},{"name":""}]},
				{"tty":"BN","conceptProperties":[{"name":"Go Brand Alias"}]}
			]}}`))
		case "/REST/rxcui/101/ndcs.json":
			_, _ = w.Write([]byte(`{"ndcGroup":{"ndcList":{"ndc":["00000123456","",null,"00000987654"]}}}`))
		case "/REST/rxcui/102/properties.json":
			_, _ = w.Write([]byte(`{"properties":{"rxcui":"102","name":"Go Generic","tty":"IN"}}`))
		case "/REST/rxcui/102/related.json":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/REST/rxcui/999/properties.json":
			_, _ = w.Write([]byte(`{"properties":{}}`))
		default:
			t.Errorf("unexpected RxNav fixture URL %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := New(Config{BaseURL: server.URL + "/REST/"})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := drugdatabase.SearchDrug(t.Context(), registry, "Go fixture drug"); !errors.Is(err, drugdatabase.ErrUnbonded) {
		t.Fatal("unconfigured drug database tried to resolve a provider")
	}
	if err := drugdatabase.SetProvider(registry, provider); err != nil || !drugdatabase.HasProvider(registry) {
		t.Fatal("RxNorm could not register")
	}
	if empty, err := drugdatabase.SearchDrug(t.Context(), registry, " "); err != nil || len(empty) != 0 || requests.Load() != 0 {
		t.Fatal("empty search made an external request")
	}
	matches, err := drugdatabase.SearchDrug(t.Context(), registry, "Go fixture drug")
	if err != nil || len(matches) != 3 || matches[0].BrandName == nil || *matches[0].BrandName != "Go Branded" ||
		matches[1].GenericName == nil || *matches[1].GenericName != "Go Generic" ||
		matches[2].GenericName != nil || matches[2].BrandName != nil || matches[2].Source != "rxnorm" {
		t.Fatalf("RxNorm brand/generic classifications changed: %v", err)
	}
	record, err := drugdatabase.GetDrug(t.Context(), registry, "101")
	if err != nil || record == nil || record.ID != "101" || record.BrandName == nil || *record.BrandName != "Go Branded" ||
		record.GenericName == nil || *record.GenericName != "Go Generic" || !slices.Equal(record.DosageForms, []string{"Go Oral Tablet"}) ||
		len(record.Ingredients) != 2 || record.Ingredients[0].ID == nil || *record.Ingredients[0].ID != "102" ||
		record.Ingredients[0].Strength != nil || record.Ingredients[1].ID != nil {
		t.Fatalf("RxNorm detail lost dosage forms, ingredient identity or fallback names: %v", err)
	}
	if degraded, err := drugdatabase.GetDrug(t.Context(), registry, "102"); err != nil || degraded == nil || degraded.GenericName == nil ||
		len(degraded.DosageForms) != 0 || len(degraded.Ingredients) != 0 {
		t.Fatal("related lookup failure masked available primary properties")
	}
	if missing, err := drugdatabase.GetDrug(t.Context(), registry, "999"); err != nil || missing != nil {
		t.Fatal("no-property response did not return nil")
	}
	if got, err := drugdatabase.GetNDCs(t.Context(), registry, "101"); err != nil ||
		!slices.Equal(got, []string{"00000123456", "00000987654"}) {
		t.Fatal("NDC codes lost leading zeros or accepted missing values")
	}
}

func TestRxNormInteractionFeedAndDeprecation(t *testing.T) {
	var status atomic.Int64
	status.Store(http.StatusOK)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/interaction/list.json" || r.URL.Query().Get("rxcuis") != "101 102" {
			t.Error("RxNorm interaction query changed its two identifiers")
		}
		w.WriteHeader(int(status.Load()))
		if status.Load() == http.StatusOK {
			_, _ = w.Write([]byte(`{"fullInteractionTypeGroup":[{"sourceName":"Go Clinical Fixture","fullInteractionType":[{"minConcept":[{"rxcui":"101"},{"rxcui":"102"}],"interactionPair":[{"severity":" SEVERE ","description":"go fixture description"},{"severity":"unexpected"}]}]}]}`))
		}
	}))
	defer server.Close()
	provider, err := New(Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ids := []drugdatabase.DrugID{"101", "102"}
	interactions, err := provider.CheckInteractions(t.Context(), ids)
	if err != nil || len(interactions) != 2 || interactions[0].Severity != drugdatabase.High ||
		!slices.Equal(interactions[0].DrugIDs, ids) || interactions[0].Description != "go fixture description" ||
		!slices.Equal(interactions[0].Sources, []string{"Go Clinical Fixture"}) || interactions[1].Severity != drugdatabase.Unknown {
		t.Fatalf("interaction feed lost severity, scope, and source metadata: %v", err)
	}
	for _, code := range []int{http.StatusNotFound, http.StatusGone, http.StatusServiceUnavailable} {
		status.Store(int64(code))
		if empty, err := provider.CheckInteractions(t.Context(), ids); err != nil || len(empty) != 0 {
			t.Fatal("deprecated feed did not return the documented empty result")
		}
	}
	status.Store(http.StatusInternalServerError)
	if _, err := provider.CheckInteractions(t.Context(), ids); !errors.Is(err, ErrUpstream) {
		t.Fatal("unexpected server failure was treated as deprecation")
	}
	if _, err := provider.CheckInteractions(t.Context(), []drugdatabase.DrugID{"101", "../go"}); !errors.Is(err, ErrInput) {
		t.Fatal("invalid RxCUI was accepted")
	}
}

func TestRxNormPublicDrugLookup(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_RXNORM_PUBLIC") != "1" {
		t.Skip("public RxNav lookup is opt-in")
	}
	provider, err := New(Config{BaseURL: DefaultBaseURL, Timeout: 8 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.GetDrug(t.Context(), "1191")
	if err != nil || result == nil || result.ID != "1191" || !strings.Contains(strings.ToLower(result.Name), "aspirin") ||
		result.GenericName == nil || result.Source != source {
		t.Fatalf("public RxNav drug lookup did not return the expected RxCUI: %v", err)
	}
}
