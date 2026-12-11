package app

import (
	_ "embed"
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

//go:embed testdata/typescript-routes.txt
var typeScriptRoutes string

func TestTypeScriptResourceRoutesAreMounted(t *testing.T) {
	contracts := map[Resource][]string{}
	for line := range strings.SplitSeq(strings.TrimSpace(typeScriptRoutes), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			t.Fatalf("malformed declared route: %q", line)
		}
		resource := Resource(fields[0])
		contracts[resource] = append(contracts[resource], fields[1]+" "+fields[2])
	}
	if len(contracts) == 0 {
		t.Fatal("the TypeScript resource route inventory is empty")
	}
	forumPath, err := forumThreadPath("", false)
	if err != nil {
		t.Fatal(err)
	}
	fixture := handlers{
		aiModels:  func(http.ResponseWriter, *http.Request) {},
		billing:   new(userBilling),
		forumPath: forumPath,
		oauth:     oauthConfig{registry: new(bond.Registry)},
		reset:     resetEmail{transport: new(capture.Provider)},
	}
	parameters := regexp.MustCompile(`:[A-Za-z_][A-Za-z_0-9]*|\{[A-Za-z_][A-Za-z_0-9]*\}`)
	pattern := func(route string) string { return strings.TrimRight(parameters.ReplaceAllString(route, "{}"), "/") }
	for resource, routes := range contracts {
		t.Run(string(resource), func(t *testing.T) {
			selected := map[Resource]bool{resource: true}
			if resource == ResourceArticle {
				selected[ResourceFollow], selected[ResourceReaction] = true, true
			}
			router := chi.NewRouter()
			fixture.mount(router, selected)
			mounted := map[string]bool{}
			if err := chi.Walk(router, func(method, path string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
				mounted[pattern(method+" "+path)] = true
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			for _, route := range routes {
				if !mounted[pattern(route)] {
					t.Errorf("published TypeScript route is missing: %s", route)
				}
			}
		})
	}
}
