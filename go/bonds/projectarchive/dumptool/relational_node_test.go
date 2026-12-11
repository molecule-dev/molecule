package dumptool_test

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const relationalArchiveNode = `
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const [entry, factory, mode, workDir] = process.argv.slice(1)
const { uri, records, files } = JSON.parse(readFileSync(0, 'utf8'))
const source = await import(pathToFileURL(entry))
const provider = source[factory]({ databaseUrls: async () => [uri] })
const projectId = 'go-archive'
if (mode === 'capture') {
  const capture = await provider.capture({ projectId, workDir })
  for (const part of capture.parts) part.content = Buffer.from(part.content).toString('base64')
  process.stdout.write(JSON.stringify(capture))
} else if (mode === 'restore') {
  await provider.restore({ projectId, records, partPath: (name) => {
    if (!Object.hasOwn(files, name)) throw new Error('Missing database archive fixture part')
    return files[name]
  } })
} else {
  throw new Error('Unexpected database archive fixture mode')
}
`

type relationalReference struct {
	entry, factory, container, uri string
	tools, bindings                []string
}

var archiveContainerName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]+$`)

func archiveContainer(t *testing.T, binding, fallback string) string {
	t.Helper()
	name := os.Getenv(binding)
	if name == "" {
		name = fallback
	}
	if !archiveContainerName.MatchString(name) {
		t.Fatal("invalid isolated database service identifier")
	}
	return name
}

func verifyRelationalReference(t *testing.T, fixture relationalReference, provider projectarchive.ExternalStateProvider,
	goSnapshot projectarchive.ExternalCapture, change, verify func(*testing.T),
) {
	t.Helper()
	entry := os.Getenv(fixture.entry)
	if entry == "" {
		t.Skip("requires the published database archive bond")
	}
	if !filepath.IsAbs(entry) {
		t.Fatal("use an absolute path to the published database archive bond")
	}
	work := t.TempDir()
	var flags strings.Builder
	for _, binding := range fixture.bindings {
		flags.WriteString(" --env " + binding)
	}
	for _, tool := range fixture.tools {
		script := "#!/bin/sh\nexec docker exec -i" + flags.String() + " " + fixture.container + " " + tool + " \"$@\"\n"
		if err := os.WriteFile(filepath.Join(work, tool), []byte(script), 0700); err != nil {
			t.Fatal("could not wrap the selected Docker database client")
		}
	}
	run := func(mode string, records []projectarchive.ExternalRecord, files map[string]string) []byte {
		t.Helper()
		input, err := json.Marshal(map[string]any{"uri": fixture.uri, "records": records, "files": files})
		if err != nil {
			t.Fatal("could not encode the isolated database fixture")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", relationalArchiveNode, entry, fixture.factory, mode, work)
		command.Dir = work
		command.Env = []string{"PATH=" + work + string(os.PathListSeparator) + os.Getenv("PATH"), "LANG=C", "LC_ALL=C"}
		command.Stdin = bytes.NewReader(input)
		output, err := command.Output()
		if err != nil {
			t.Fatalf("published database archive %s failed: %v", mode, err)
		}
		return output
	}
	var referenceSnapshot projectarchive.ExternalCapture
	if err := json.Unmarshal(run("capture", nil, nil), &referenceSnapshot); err != nil || len(referenceSnapshot.Records) != 1 ||
		len(referenceSnapshot.Parts) != 1 || referenceSnapshot.Records[0].ID != goSnapshot.Records[0].ID ||
		!strings.HasPrefix(referenceSnapshot.Records[0].ID, "go-") {
		t.Fatal("published database archive did not return the selected database")
	}
	change(t)
	if err := provider.Restore(t.Context(), restoreInput(t, referenceSnapshot)); err != nil {
		t.Fatalf("Go could not restore the published database archive: %v", err)
	}
	verify(t)
	change(t)
	goRestore := restoreInput(t, goSnapshot)
	file, err := goRestore.PartPath(goRestore.Records[0].Part)
	if err != nil || file == "" {
		t.Fatal("could not locate the native database archive part")
	}
	run("restore", goRestore.Records, map[string]string{goRestore.Records[0].Part: file})
	verify(t)
}
