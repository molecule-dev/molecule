package sprites

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"testing"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	fly "github.com/superfly/sprites-go"
)

func TestSpritesLifecycleStatesMatchPublishedProvider(t *testing.T) {
	statuses := []string{"running", "WARM", "cold", "initializing", ""}
	binding := Provider{config: Config{NamePrefix: "go-sprite-"}}
	fixture := fly.SpriteList{Sprites: make([]fly.SpriteInfo, len(statuses))}
	for i, status := range statuses {
		project := "go-state-" + strconv.Itoa(i)
		name, err := binding.name(project)
		if err != nil {
			t.Fatal(err)
		}
		fixture.Sprites[i] = fly.SpriteInfo{Name: name, Status: status, Labels: []string{encode(projectTag, project)}}
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/sprites" || r.URL.Query().Get("prefix") != "go-sprite-" ||
			r.Header.Get("Authorization") != "Bearer go-sprites-status-test" {
			t.Error("unexpected Sprites inventory request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(fixture)
	}))
	t.Cleanup(upstream.Close)
	provider, err := New(Config{Token: "go-sprites-status-test", NamePrefix: "go-sprite-", BaseURL: upstream.URL})
	if err != nil {
		t.Fatal(err)
	}
	states := func(query codesandbox.Query) []codesandbox.Status {
		t.Helper()
		rows, err := provider.List(t.Context(), query)
		if err != nil {
			t.Fatal(err)
		}
		result := make([]codesandbox.Status, 0, len(rows))
		for _, row := range rows {
			result = append(result, row.Status)
		}
		return result
	}
	actual := states(codesandbox.Query{})
	if !slices.Equal(actual, []codesandbox.Status{codesandbox.Running, codesandbox.Sleeping, codesandbox.Stopped, codesandbox.Creating, codesandbox.Creating}) {
		t.Fatalf("Sprites normalized unexpected states: %v", actual)
	}
	if stopped := states(codesandbox.Query{Status: codesandbox.Stopped}); !slices.Equal(stopped, []codesandbox.Status{codesandbox.Stopped}) {
		t.Fatal("the stopped-state inventory filter included a different state")
	}
	if pending := states(codesandbox.Query{Statuses: []codesandbox.Status{codesandbox.Stopped, codesandbox.Creating}}); !slices.Equal(pending, actual[2:]) {
		t.Fatal("the inventory filter lost stopped or transitional sprites")
	}
	t.Run("published", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_SPRITES_NODE_DIR")
		if directory == "" {
			t.Skip("requires the pinned published Sprites provider")
		}
		data, err := json.Marshal(statuses)
		if err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
import {mapSpriteStatus} from '@molecule/api-code-sandbox-flyio-sprites';
process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map(mapSpriteStatus)));
`, string(data))
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var reference []codesandbox.Status
		if err != nil || json.Unmarshal(output, &reference) != nil || !slices.Equal(actual, reference) {
			t.Fatal("Go and the published Sprites provider normalized different states")
		}
	})
}
