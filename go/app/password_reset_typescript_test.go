package app

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
)

func TestPublishedPasswordResetWithoutEmailTransport(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_USER_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned published user package")
	}
	if !filepath.IsAbs(modules) {
		t.Fatal("the published user package requires an absolute fixture directory")
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedResetWithoutEmail)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var published []struct {
		StatusCode int
		Body       struct{ ErrorKey string }
	}
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != 4 {
		t.Fatal("the published user package did not return all password reset outcomes")
	}
	t.Setenv("MOLECULE_ACTIVITY_URL", "")
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-password-reset-provider.sqlite"))
	if err != nil {
		t.Fatal("could not open the scoped password reset database")
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}})
	requests := []struct{ route, body string }{
		{"forgot-password", `{}`},
		{"forgot-password", `{"email":"go-user@example.invalid"}`},
		{"forgot-password", `{"email":"go-unknown@example.invalid"}`},
		{"reset-password", `{}`},
	}
	for i, request := range requests {
		reply := fixture.call(published[i].StatusCode, "POST", "/api/users/"+request.route, "", request.body)
		var current struct{ ErrorKey string }
		if json.Unmarshal(reply.Body.Bytes(), &current) != nil || current != published[i].Body || current.ErrorKey == "" {
			t.Fatalf("password reset error keys differ from the published package in case %d", i)
		}
	}
}

const publishedResetWithoutEmail = `
import { handlers } from '@molecule/api-resource-user'
const resource = { name: 'user', tableName: 'users' }
const forgot = handlers.forgotPassword(resource)
const reset = handlers.resetPassword(resource)
process.stdout.write(JSON.stringify(await Promise.all([
  forgot({ body: {} }),
  forgot({ body: { email: 'go-user@example.invalid' } }),
  forgot({ body: { email: 'go-unknown@example.invalid' } }),
  reset({ body: {} }),
])));
`
