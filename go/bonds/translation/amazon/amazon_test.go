package amazon_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/smithy-go/encoding/cbor"

	"github.com/molecule-dev/molecule/go/bonds/translation/amazon"
	"github.com/molecule-dev/molecule/go/core/translation"
)

func TestAmazonProtocol(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") || r.Method != "POST" || r.Header.Get("Smithy-Protocol") != "rpc-v2-cbor" {
			t.Error("Amazon Translate should send a signed AWS RPC v2 CBOR request")
			w.WriteHeader(401)
			return
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, 32<<10))
		if err != nil {
			t.Error("could not read the CBOR request")
			w.WriteHeader(400)
			return
		}
		input, err := cbor.Decode(raw)
		fields, valid := input.(cbor.Map)
		if err != nil || !valid {
			t.Error("unexpected CBOR request shape")
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/cbor")
		w.Header().Set("Smithy-Protocol", "rpc-v2-cbor")
		switch r.URL.Path {
		case "/service/AWSShineFrontendService_20170701/operation/TranslateText":
			settings, _ := fields["Settings"].(cbor.Map)
			terms, _ := fields["TerminologyNames"].(cbor.List)
			if fields["Text"] != cbor.String("Hello {{0}} & {{1}}") || fields["SourceLanguageCode"] != cbor.String("auto") ||
				fields["TargetLanguageCode"] != cbor.String("de") || settings["Formality"] != cbor.String("FORMAL") || len(terms) != 1 || terms[0] != cbor.String("go-terms") {
				t.Error("Amazon Translate request lost placeholder offset, formality or glossary")
			}
			_, _ = w.Write(cbor.Encode(cbor.Map{"TranslatedText": cbor.String("{{1}} und {{0}} Hallo"), "SourceLanguageCode": cbor.String("en"), "TargetLanguageCode": cbor.String("de")}))
		case "/service/AWSShineFrontendService_20170701/operation/ListLanguages":
			if fields["DisplayLanguageCode"] != cbor.String("en") {
				t.Error("Amazon Translate language list missing localization")
			}
			if fields["NextToken"] == nil {
				_, _ = w.Write(cbor.Encode(cbor.Map{"Languages": cbor.List{cbor.Map{"LanguageCode": cbor.String("en"), "LanguageName": cbor.String("English")}}, "NextToken": cbor.String("fixture-page")}))
			} else {
				_, _ = w.Write(cbor.Encode(cbor.Map{"Languages": cbor.List{cbor.Map{"LanguageCode": cbor.String("de"), "LanguageName": cbor.String("German")}}}))
			}
		default:
			t.Error("unexpected Amazon Translate operation")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := amazon.Open(t.Context(), amazon.Config{Region: "us-east-1", Endpoint: srv.URL,
		Credentials: credentials.NewStaticCredentialsProvider("fixture-key", "fixture-secret", "")})
	if err != nil {
		t.Fatal(err)
	}
	const input = "Hello {{0}} & go<Brand>"
	result, err := provider.Translate(t.Context(), translation.Request{Texts: []string{input}, TargetLang: "de", Formality: "prefer_more", GlossaryID: "go-terms", Protect: []string{"go<Brand>"}})
	if err != nil || len(result.Translations) != 1 || result.Translations[0].Text != "go<Brand> und {{0}} Hallo" || result.Translations[0].DetectedSourceLang != "en" {
		t.Fatalf("Amazon Translate did not restore the masked value without consuming caller tokens: %v", err)
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != int64(len(input)) || usage.Limit != nil {
		t.Fatalf("Amazon Translate process usage did not normalize: %v", err)
	}
	languages, err := provider.Languages(t.Context(), translation.Source)
	if err != nil || len(languages) != 2 || languages[1].Name != "German" {
		t.Fatalf("Amazon Translate did not paginate its languages: %v", err)
	}
}

func TestAmazonTranslationLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AWS_TRANSLATE") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_AWS_TRANSLATE=1 for the bounded AWS translation call")
	}
	provider, err := amazon.Open(t.Context(), amazon.Config{})
	if err != nil {
		t.Fatal("live AWS translation configuration is invalid")
	}
	result, err := provider.Translate(t.Context(), translation.Request{
		Texts: []string{"Good morning, go-fixture"}, SourceLang: "en", TargetLang: "de", Protect: []string{"go-fixture"},
	})
	if err != nil || len(result.Translations) != 1 || !strings.Contains(result.Translations[0].Text, "go-fixture") {
		t.Fatalf("live AWS Translate failed its protected-text contract: %v", err)
	}
}
