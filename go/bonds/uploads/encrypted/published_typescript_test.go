package encrypted_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/encryption/aes"
	"github.com/molecule-dev/molecule/go/bonds/uploads/encrypted"
	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/core/uploads"
)

func TestEncryptedFilesMatchPublishedTypeScript(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_ENCRYPTED_UPLOADS_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript encrypted upload provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript upload fixture")
	}
	root := t.TempDir()
	store, err := filesystem.Open(t.Context(), root, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	key := strings.Repeat("d2", 32)
	cipher, err := aes.New(aes.Config{Key: key})
	if err != nil {
		t.Fatal(err)
	}
	p, err := encrypted.New(encrypted.Config{Inner: store, Encryption: cipher, ChunkBytes: 4096, CiphertextTempDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	const owner = "go-owner-ä"
	goData := strings.Repeat("go-uploaded-payload ", 600)
	goFile, err := p.Upload(t.Context(), uploads.Input{Field: owner, Filename: "go-original.txt", MIMEType: "text/plain", Body: strings.NewReader(goData)})
	if err != nil || !encrypted.IsEncryptedID(goFile.ID) {
		t.Fatal("Go did not create its encrypted fixture")
	}
	legacy, err := store.Upload(t.Context(), uploads.Input{Filename: "go-legacy.txt", MIMEType: "text/plain", Body: strings.NewReader("go-legacy")})
	if err != nil {
		t.Fatal(err)
	}
	const script = `
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createProvider as aes} from '@molecule/api-encryption-aes';
import {createProvider,parseEncryptedId} from '@molecule/api-uploads-encrypted';
import {provider as inner} from '@molecule/api-uploads-filesystem';
const [goId,legacy,owner] = process.argv.slice(1);
const encryption = aes({key:process.env.GO_ENCRYPTION_FIXTURE_KEY});
const p = createProvider({inner,encryption,chunkBytes:4096});
const collect = async stream => { const parts=[]; for await (const part of stream) parts.push(Buffer.from(part)); return Buffer.concat(parts); };
const parsed = parseEncryptedId(goId);
assert.equal(parsed.context,owner);
await assert.rejects(p.getFile(goId,{expectContext:'go-unrelated'}),{name:'EncryptionContextMismatchError'});
const fromGo = await collect(await p.getFile(goId,{expectContext:owner}));
assert.equal(fromGo.toString(),'go-uploaded-payload '.repeat(600));
const ciphertext = await collect(await inner.getFile(parsed.innerId));
assert.equal(ciphertext.includes('go-uploaded-payload'),false);
assert.equal((await collect(await p.getFile(legacy,{expectContext:owner}))).toString(),'go-legacy');
let failed;
const file = p.upload(owner,Readable.from([Buffer.from('go-typescript-payload '.repeat(700))]),
  {filename:'go-published.txt',encoding:'7bit',mimeType:'text/plain'}, error=>{failed=error});
await file.uploadPromise;
assert.equal(failed,undefined);
assert.equal(parseEncryptedId(file.id).context,owner);
assert.ok(file.size > String('go-typescript-payload '.repeat(700)).length);
await p.deleteFile(goId);
assert.equal(await p.getFile(goId),null);
process.stdout.write(JSON.stringify({id:file.id,size:file.size}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, goFile.ID, legacy.ID, owner)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "FILE_UPLOAD_PATH=" + root, "GO_ENCRYPTION_FIXTURE_KEY=" + key}
	output, err := command.Output()
	var received struct {
		ID   string
		Size int64
	}
	if err != nil || json.Unmarshal(output, &received) != nil || !encrypted.IsEncryptedID(received.ID) {
		t.Fatal("the published encrypted provider did not complete the shared upload fixture")
	}
	fromTS, ok := encrypted.ParseID(received.ID)
	if !ok || fromTS.Context != owner {
		t.Fatal("Go could not recover the TypeScript upload context")
	}
	if info, err := os.Stat(filepath.Join(root, fromTS.InnerID)); err != nil || info.Size() != received.Size {
		t.Fatal("published upload metadata did not account for the ciphertext bytes")
	}
	if _, err := p.Get(ctx, goFile.ID); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("the TypeScript provider left the Go ciphertext after deletion")
	}
	stream, err := p.GetExpected(ctx, received.ID, new(owner))
	if err != nil {
		t.Fatal(err)
	}
	decoded, readErr := io.ReadAll(stream)
	closeErr := stream.Close()
	if readErr != nil || closeErr != nil || string(decoded) != strings.Repeat("go-typescript-payload ", 700) {
		t.Fatal("Go did not authenticate and decrypt the TypeScript upload")
	}
	if err := p.Delete(ctx, received.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Get(ctx, fromTS.InnerID); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("Go did not delete the TypeScript ciphertext")
	}
}
