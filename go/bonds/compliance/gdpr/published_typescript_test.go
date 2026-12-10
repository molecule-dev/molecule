package gdpr_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/compliance/gdpr"
	"github.com/molecule-dev/molecule/go/core/compliance"
)

type deletionWire struct {
	Status    compliance.DeletionStatus
	Deleted   []compliance.DataCategory
	Retained  []compliance.DataCategory
	Completed bool
}

func deletionSummary(result compliance.DeletionResult) deletionWire {
	return deletionWire{result.Status, result.DeletedCategories, result.RetainedCategories, result.CompletedAt != nil}
}

func TestGDPRMatchesPublishedConsentAndErasure(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_GDPR_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript GDPR package")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript GDPR fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-compliance-gdpr';
const user = 'go-gdpr-audit';
const data = {profile:'go-profile',billing:'go-invoice',content:'go-document'};
const categories = ['profile','billing','content'];
const p = createProvider({categories,defaultLegalBasis:'contract',dataCollectors:categories.map(category => ({
  category,collect: async id => {assert.equal(id,user);return data[category] ?? null},
  ...(category === 'profile' || category === 'billing' ? {delete: async id => {assert.equal(id,user);delete data[category]}} : {}),
}))});
await p.setConsent(user,{purpose:'go-newsletter',granted:true});
await p.setConsent(user,{purpose:'go-newsletter',granted:false});
await p.setConsent(user,{purpose:'go-fiscal',granted:true,legalBasis:'legal_obligation'});
const reduceExport = ({format,categories,data:{consents=[],...data}}) => ({format,categories,data,consents:consents.map(({purpose,granted,legalBasis})=>({purpose,granted,legalBasis}))});
const reduceDeletion = ({status,deletedCategories,retainedCategories,completedAt}) => ({status,deleted:deletedCategories,retained:retainedCategories,completed:Boolean(completedAt)});
const initial = reduceExport(await p.exportUserData(user,'csv'));
const deleted = reduceDeletion(await p.deleteUserData(user));
const failed = reduceDeletion(await p.deleteUserData(user,{categories:['content']}));
const final = reduceExport(await p.exportUserData(user));
const retained = reduceDeletion(await p.deleteUserData(user,{categories:['billing']}));
const completed = reduceDeletion(await p.deleteUserData(user,{categories:['billing'],retainLegalObligations:false}));
assert.equal(data.billing,undefined);
const log = (await p.getDataProcessingLog(user)).map(({userId,activity,category,legalBasis,processor})=>[userId,activity,category,legalBasis,processor]);
const defaults = createProvider();
const initialConsent = await defaults.getConsent(user);
assert.equal(initialConsent.userId,user);
assert.ok(initialConsent.updatedAt instanceof Date);
assert.deepEqual(initialConsent.consents,[]);
const defaultExport = reduceExport(await defaults.exportUserData(user));
const defaultBasis = (await defaults.getDataProcessingLog(user))[0].legalBasis;
process.stdout.write(JSON.stringify({initial,deleted,failed,final,retained,completed,log,defaultExport,defaultBasis}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published GDPR provider did not finish the synthetic subject fixture")
	}
	type exportWire struct {
		Format     compliance.ExportFormat
		Categories []compliance.DataCategory
		Data       map[string]any
		Consents   []compliance.ConsentUpdate
	}
	type workflow struct {
		Initial, Final, DefaultExport        exportWire
		Deleted, Failed, Retained, Completed deletionWire
		DefaultBasis                         compliance.LegalBasis
		Log                                  [][]string
	}
	var published workflow
	if json.Unmarshal(output, &published) != nil || published.Deleted.Status != compliance.Partial || published.Failed.Status != compliance.Failed {
		t.Fatal("the published provider did not return its consent and erasure evidence")
	}
	const user = "go-gdpr-audit"
	categories := []compliance.DataCategory{compliance.Profile, compliance.Billing, compliance.Content}
	data := map[compliance.DataCategory]string{compliance.Profile: "go-profile", compliance.Billing: "go-invoice", compliance.Content: "go-document"}
	var sources []gdpr.DataCollector
	for _, category := range categories {
		source := gdpr.DataCollector{Category: category, Collect: func(_ context.Context, subject string) (any, error) {
			if subject != user {
				t.Fatal("collector received an unrelated subject")
			}
			if value, present := data[category]; present {
				return value, nil
			}
			return nil, nil
		}}
		if category != compliance.Content {
			source.Delete = func(_ context.Context, subject string) error {
				if subject != user {
					t.Fatal("erasure targeted an unrelated subject")
				}
				delete(data, category)
				return nil
			}
		}
		sources = append(sources, source)
	}
	p, err := gdpr.New(gdpr.Config{Categories: categories, DefaultLegalBasis: compliance.Contract, DataCollectors: sources})
	if err != nil {
		t.Fatal("could not initialize the synthetic GDPR provider")
	}
	for _, update := range []compliance.ConsentUpdate{
		{Purpose: "go-newsletter", Granted: true},
		{Purpose: "go-newsletter", Granted: false},
		{Purpose: "go-fiscal", Granted: true, LegalBasis: compliance.LegalObligation},
	} {
		if err := p.SetConsent(ctx, user, update); err != nil {
			t.Fatal("consent update failed")
		}
	}
	export := func(format compliance.ExportFormat) exportWire {
		t.Helper()
		result, err := p.ExportUserData(ctx, user, format)
		if err != nil || result.UserID != user || result.ExportedAt.IsZero() {
			t.Fatal("the provider did not export the fixture subject")
		}
		consent, err := p.GetConsent(ctx, user)
		if err != nil || consent.UserID != user || consent.UpdatedAt.IsZero() {
			t.Fatal("could not read the fixture consent record")
		}
		entries, ok := result.Data["consents"].([]compliance.ConsentEntry)
		if !ok || !reflect.DeepEqual(entries, consent.Consents) {
			t.Fatal("the export did not include the same subject's consent history")
		}
		out := exportWire{Format: result.Format, Categories: result.Categories, Data: result.Data, Consents: []compliance.ConsentUpdate{}}
		for _, entry := range entries {
			out.Consents = append(out.Consents, compliance.ConsentUpdate{Purpose: entry.Purpose, Granted: entry.Granted, LegalBasis: entry.LegalBasis})
		}
		delete(out.Data, "consents")
		return out
	}
	remove := func(options compliance.DeletionOptions) deletionWire {
		t.Helper()
		result, err := p.DeleteUserData(ctx, user, options)
		if err != nil || result.UserID != user || result.RequestedAt.IsZero() {
			t.Fatal("synthetic category erasure failed")
		}
		return deletionSummary(result)
	}
	actual := workflow{Initial: export(compliance.CSV)}
	actual.Deleted = remove(compliance.DeletionOptions{})
	actual.Failed = remove(compliance.DeletionOptions{Categories: []compliance.DataCategory{compliance.Content}})
	actual.Final = export("")
	actual.Retained = remove(compliance.DeletionOptions{Categories: []compliance.DataCategory{compliance.Billing}})
	retainLegal := false
	actual.Completed = remove(compliance.DeletionOptions{Categories: []compliance.DataCategory{compliance.Billing}, RetainLegalObligations: &retainLegal})
	if _, present := data[compliance.Billing]; present {
		t.Fatal("the opted-in billing erasure did not reach the collector")
	}
	log, err := p.GetDataProcessingLog(ctx, user)
	if err != nil {
		t.Fatal("could not read the fixture processing log")
	}
	for _, entry := range log {
		actual.Log = append(actual.Log, []string{entry.UserID, entry.Activity, string(entry.Category), string(entry.LegalBasis), entry.Processor})
	}
	defaults, err := gdpr.New(gdpr.Config{})
	if err != nil {
		t.Fatal(err)
	}
	empty, err := defaults.GetConsent(ctx, user)
	if err != nil || empty.UserID != user || empty.UpdatedAt.IsZero() || empty.Consents == nil || len(empty.Consents) != 0 {
		t.Fatal("unexpected initial consent for a new subject")
	}
	defaultExport, err := defaults.ExportUserData(ctx, user, "")
	if err != nil {
		t.Fatal(err)
	}
	defaultLog, err := defaults.GetDataProcessingLog(ctx, user)
	if err != nil || len(defaultLog) != 1 {
		t.Fatal("default export did not record the processing activity")
	}
	actual.DefaultExport = exportWire{Format: defaultExport.Format, Categories: defaultExport.Categories, Data: defaultExport.Data, Consents: []compliance.ConsentUpdate{}}
	actual.DefaultBasis = defaultLog[0].LegalBasis
	if _, err := gdpr.New(gdpr.Config{AutoPurge: true}); !errors.Is(err, gdpr.ErrConfig) {
		t.Fatal("provider accepted automatic erasure without a retention sweep")
	}
	if !reflect.DeepEqual(actual, published) {
		t.Fatal("Go GDPR exports, consent, erasure or processing history differed from the published workflow")
	}
}
