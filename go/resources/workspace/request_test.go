package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestPublishedWorkspaceValidationWire(t *testing.T) {
	root := os.Getenv("MOLECULE_TEST_WORKSPACE_NODE_DIR")
	if root == "" {
		t.Skip("requires the published workspace validation fixture")
	}
	if !filepath.IsAbs(root) {
		t.Fatal("use an absolute workspace fixture directory")
	}
	type sample struct {
		Operation string `json:"operation"`
		Payload   string `json:"payload"`
	}
	samples := []sample{
		{"create", `[]`},
		{"create", `{}`},
		{"create", `{"name":[],"slug":"Go invalid?"}`},
		{"create", `{"name":"go-workspace","Slug":"go-unused"}`},
		{"create", `{"name":"` + strings.Repeat("🚀", 255) + `","slug":"go-workspace"}`},
		{"create", `{"name":"` + strings.Repeat("🚀", 256) + `","slug":""}`},
		{"update", `{"name":null,"slug":["go-invalid"]}`},
		{"update", `{"ignored":"go-unused"}`},
		{"invite", `{"email":"go-person%name@example.test","role":false}`},
		{"invite", `{"email":"Go-Name@EXAMPLE.TEST"}`},
		{"invite", `{"email":"` + strings.Repeat("x", 260) + `","role":null}`},
		{"invite", `{"email":" go-invalid@example.test "}`},
		{"role", `{"Role":"owner"}`},
		{"role", `{"role":"admin"}`},
		{"accept", `{"token":""}`},
		{"accept", `{"token":119}`},
		{"accept", `{"token":"` + strings.Repeat("🚀", 128) + `"}`},
		{"accept", `{"token":"` + strings.Repeat("🚀", 129) + `"}`},
	}
	wire, err := json.Marshal(samples)
	if err != nil {
		t.Fatal(err)
	}
	const source = `
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const entry = join(process.argv[1], 'node_modules', '@molecule', 'api-resource-workspace', 'dist', 'validation.js')
const { createWorkspaceSchema, updateWorkspaceSchema, inviteMemberSchema, acceptInviteSchema, updateMemberRoleSchema } = await import(pathToFileURL(entry))
const schemas = { create: createWorkspaceSchema, update: updateWorkspaceSchema, invite: inviteMemberSchema, accept: acceptInviteSchema, role: updateMemberRoleSchema }
const results = JSON.parse(readFileSync(0, 'utf8')).map(({ operation, payload }) => {
  const parsed = schemas[operation].safeParse(JSON.parse(payload))
  return parsed.success ? [] : parsed.error.issues.map(({ path, code, message }) => ({ field: path.join('.'), code, message }))
})
process.stdout.write(JSON.stringify(results))
`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", source, root)
	command.Dir = root
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(wire)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("the published workspace validator failed: %v", err)
	}
	var expected [][]validation.Issue
	if json.Unmarshal(output, &expected) != nil || len(expected) != len(samples) {
		t.Fatal("published workspace validator returned unexpected diagnostics")
	}
	for index, tc := range samples {
		var actual []validation.Issue
		raw := json.RawMessage(tc.Payload)
		switch tc.Operation {
		case "create":
			_, actual = DecodeCreate(raw)
		case "update":
			_, actual = DecodeUpdate(raw)
		case "invite":
			_, actual = DecodeInvite(raw)
		case "accept":
			_, actual = DecodeAccept(raw)
		case "role":
			_, actual = DecodeRole(raw)
		default:
			t.Fatal("unrecognized workspace validation fixture")
		}
		if !slices.Equal(actual, expected[index]) {
			t.Errorf("case %d (%s) produced %+v instead of %+v", index, tc.Operation, actual, expected[index])
		}
	}
	input, issues := DecodeInvite(json.RawMessage(`{"email":"Go-Name@EXAMPLE.TEST","workspaceId":"go-untrusted"}`))
	if len(issues) != 0 || input.Email != "Go-Name@EXAMPLE.TEST" || input.Role != Member {
		t.Fatal("invitation decoding changed the email or omitted the default role")
	}
}
