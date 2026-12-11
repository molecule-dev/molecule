package objectstorage

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const nodeReference = `
const fs = require("node:fs");
const path = require("node:path");
const artifact = require(path.join(process.argv[1], "artifact.js"));
const tar = require(path.join(process.argv[1], "tar.js"));
const restored = artifact.validateArtifact(Buffer.from(fs.readFileSync(0, "utf8"), "base64"), "go-interop", 1048576, 1048576);
if (restored.manifest.formatVersion !== 3 || restored.manifest.projectId !== "go-archive" ||
    restored.parts.length !== 2 || restored.parts[0].content[2] !== 255 ||
    restored.parts[1].path !== "source/résumé.txt" || restored.parts[1].mode !== 0o775 ||
    restored.parts[1].meta === undefined) {
  process.exitCode = 2;
} else {
  const parts = [
    {path:"unicode/go-😀.txt", content:Buffer.from("go-utf16\n"), mode:0o644, kind:"", meta:{"\u2029":"go-\u2028","😀":"go-emoji"}},
    {path:"unicode/go-\uE000.txt", content:Buffer.from([0,200,10]), mode:0o755},
  ];
  const header = {formatVersion:3, projectId:"go-typescript", createdAt:"2026-12-07T19:43:25.000Z", count:2,
    bytes:artifact.totalBytes(parts), metadata:{}};
  const digest=artifact.partsDigest(parts,header);
  const manifest={formatVersion:header.formatVersion, projectId:header.projectId, createdAt:header.createdAt,
    parts:{count:header.count,bytes:header.bytes,sha256:digest}, entries:artifact.entriesIndexOf(parts), metadata:header.metadata};
  const members=[{path:"manifest.json",content:Buffer.from(JSON.stringify(manifest))},
    ...parts.map(part=>({...part,path:"parts/"+part.path}))];
  const data=tar.gzipBytes(tar.createTar(members));
  process.stdout.write(JSON.stringify({digest, sourceDigest:restored.manifest.parts.sha256, artifact:Buffer.from(data).toString("base64")}));
}
`

func TestTypeScriptProjectArchiveInteroperabilityLive(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_PROJECT_ARCHIVE_TS_DIR")
	if directory == "" {
		t.Skip("set MOLECULE_TEST_PROJECT_ARCHIVE_TS_DIR to compiled Molecule archive codec source")
	}
	path, err := filepath.Abs(directory)
	if err != nil {
		t.Fatal(err)
	}
	input := fixtureInput()
	parts, size, err := normalize(input, false, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	body, manifest, err := encodeArtifact(input, parts, size, fixedTime(), 1<<20, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "-e", nodeReference, path)
	command.Stdin = bytes.NewBufferString(base64.StdEncoding.EncodeToString(body))
	result, err := command.Output()
	if err != nil {
		t.Fatalf("TypeScript object archive codec did not accept the Go artifact: %v", err)
	}
	var observed struct {
		Digest       string
		SourceDigest string
		Artifact     []byte
	}
	if err := json.Unmarshal(result, &observed); err != nil || observed.SourceDigest != manifest.Parts.SHA256 {
		t.Fatal("TypeScript parsed a different manifest digest")
	}
	decoded, err := inspectArtifact(observed.Artifact, 1<<20, 1<<20, &projectarchive.Verification{})
	if err != nil {
		t.Fatalf("Go did not accept the TypeScript archive: %v", err)
	}
	got := decoded.manifest
	if got.ProjectID != "go-typescript" || got.Parts.SHA256 != observed.Digest || len(decoded.parts) != 2 ||
		decoded.parts[0].Path != "unicode/go-😀.txt" || decoded.parts[0].Kind == nil || *decoded.parts[0].Kind != "" ||
		decoded.parts[1].Path != "unicode/go-\uE000.txt" || decoded.parts[1].mode != 0755 || !bytes.Equal(decoded.parts[1].Content, []byte{0, 200, 10}) {
		t.Fatal("Go reconstructed different content or metadata from the TypeScript archive")
	}
}
