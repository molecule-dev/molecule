package projectarchive

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type testArchive struct{}

func (*testArchive) Archive(context.Context, Input) (Result, error) { return Result{}, nil }
func (*testArchive) Restore(context.Context, RestoreInput) (RestoreResult, error) {
	return RestoreResult{}, nil
}
func (*testArchive) Status(context.Context, string) (*Status, error) { return nil, nil }
func (*testArchive) Remove(context.Context, string) error            { return nil }

type testExternal string

func (e testExternal) Kind() string { return string(e) }
func (testExternal) Capture(context.Context, ExternalCaptureInput) (ExternalCapture, error) {
	return ExternalCapture{Parts: []Part{}, Records: []ExternalRecord{}}, nil
}
func (testExternal) Restore(context.Context, ExternalRestoreInput) error { return nil }

func TestRequiredArchiveAndOptionalNamedState(t *testing.T) {
	registry := new(bond.Registry)
	if _, err := RequireProvider(registry); !errors.Is(err, ErrNoProvider) {
		t.Fatal("unwired project archive did not fail closed")
	}
	if HasExternalStateProviders(registry) {
		t.Fatal("empty external-state registry reported a bonded provider")
	}
	archive := &testArchive{}
	if err := SetProvider(registry, archive); err != nil {
		t.Fatal(err)
	}
	if got, err := RequireProvider(registry); err != nil || got != archive || !HasProvider(registry) {
		t.Fatal("registered archive could not be selected")
	}
	for _, id := range []testExternal{"sqlite", "postgresql"} {
		if err := SetExternalStateProvider(registry, id); err != nil {
			t.Fatal(err)
		}
	}
	named, err := GetExternalStateProviders(registry)
	if err != nil || !HasExternalStateProviders(registry) || len(named) != 2 {
		t.Fatal("named state registry did not return both independent providers")
	}
	delete(named, "sqlite")
	if provider, found := GetExternalStateProvider(registry, "sqlite"); !found || provider.Kind() != "sqlite" {
		t.Fatal("mutating a snapshot changed the shared registry")
	}
	if _, found := GetExternalStateProvider(registry, "missing"); found {
		t.Fatal("unknown state kind resolved to an unrelated provider")
	}
}

func TestArchiveVerificationAndExternalScalarWire(t *testing.T) {
	verification := Verification{Downloaded: true, ChecksumMatched: true, ManifestParsed: true, EntriesMatched: true, DigestMatched: true}
	if !verification.Verified() {
		t.Fatal("complete read-back proof did not verify")
	}
	for _, change := range []func(*Verification){
		func(v *Verification) { v.Downloaded = false }, func(v *Verification) { v.ChecksumMatched = false },
		func(v *Verification) { v.ManifestParsed = false }, func(v *Verification) { v.EntriesMatched = false },
		func(v *Verification) { v.DigestMatched = false }, func(v *Verification) { v.Error = "unverified" },
	} {
		incomplete := verification
		change(&incomplete)
		if incomplete.Verified() {
			t.Fatal("a partial verification allowed the archive to be trusted")
		}
	}
	record := ExternalRecord{Kind: "sqlite", ID: "go-db", Part: "database/go-db", Detail: map[string]DetailValue{
		"format": DetailString("sqlite"), "size": DetailNumber(10), "complete": DetailBoolean(true), "reference": {},
	}}
	encoded, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	var decoded ExternalRecord
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if format, ok := decoded.Detail["format"].StringValue(); !ok || format != "sqlite" || !decoded.Detail["reference"].IsNull() {
		t.Fatal("restore record did not preserve its scalar metadata")
	}
	var value DetailValue
	if err := json.Unmarshal([]byte("[\"not-scalar\"]"), &value); !errors.Is(err, ErrInput) {
		t.Fatal("restore record unexpectedly accepted a non-scalar value")
	}
}
