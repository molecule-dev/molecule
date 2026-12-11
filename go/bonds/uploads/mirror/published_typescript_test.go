package mirror_test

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

	"github.com/molecule-dev/molecule/go/bonds/uploads/mirror"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/internal/uploadtest"
)

func TestMirrorReadsAndDeletesPublishedCopiesLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_MIRROR_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript mirror, filesystem, and S3 packages")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript upload fixture")
	}
	local, root := localStorage(t)
	remote := uploadtest.OpenMinIO(t, "mirror-reference", 128<<10)
	p, err := mirror.New(mirror.Config{Targets: []mirror.Target{
		{Name: "go-local", Storage: local}, {Name: "go-minio", Storage: remote.Storage},
	}, TempDir: t.TempDir()})
	if err != nil {
		t.Fatal("could not create the isolated mirror")
	}
	native, err := p.Upload(t.Context(), uploads.Input{Body: strings.NewReader("go-native-mirror"),
		Field: "go-fixture", Filename: "go-native.txt", MIMEType: "text/plain"})
	if err != nil || !native.Uploaded {
		t.Fatal("the Go mirror did not produce its two copies")
	}
	const script = `
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [directory,bucket,prefix,nativeId] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(directory,'node_modules','@molecule',name,'dist','index.js')));
const {provider: local} = await load('api-uploads-filesystem');
const {createProvider: s3} = await load('api-uploads-s3');
const {createProvider,decodeMirrorId,encodeMirrorId} = await load('api-uploads-mirror');
const remote = s3({bucket,keyPrefix:prefix,forcePathStyle:true,
  endpoint:process.env.DEPLOY_TARGET_S3_ENDPOINT,region:process.env.DEPLOY_TARGET_S3_REGION || 'us-east-1',
  credentials:{accessKeyId:process.env.DEPLOY_TARGET_S3_ACCESS_KEY_ID,secretAccessKey:process.env.DEPLOY_TARGET_S3_SECRET_ACCESS_KEY}});
const mirror = createProvider({targets:[{name:'go-local',provider:local},{name:'go-minio',provider:remote}]});
const read = async source => {
  assert.ok(source);
  const chunks = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
};
try {
  const copies = decodeMirrorId(nativeId);
  assert.deepEqual(copies.map(copy=>copy.target),['go-local','go-minio']);
  assert.ok(copies[1].id.startsWith(prefix));
  assert.equal(encodeMirrorId(copies),nativeId);
  assert.equal(await read(await local.getFile(copies[0].id)),'go-native-mirror');
  assert.equal(await read(await remote.getFile(copies[1].id)),'go-native-mirror');
  await local.deleteFile(copies[0].id);
  assert.equal(await read(await mirror.getFile(nativeId)),'go-native-mirror');
  assert.deepEqual((await mirror.locate(nativeId)).map(copy=>copy.present),['unknown',true]);
  await assert.rejects(mirror.deleteFile(nativeId),{code:'ENOENT'});
  assert.equal(await mirror.getFile(nativeId),null);
  const file = mirror.upload('go-fixture',Readable.from([Buffer.from('go-published-mirror')]),
    {filename:'go-published.txt',encoding:'7bit',mimeType:'text/plain'}, () => {});
  await file.uploadPromise;
  assert.equal(file.uploaded,true);
  assert.equal(file.size,'go-published-mirror'.length);
  assert.equal(decodeMirrorId(file.id).length,2);
  process.stdout.write(JSON.stringify({id:file.id}));
} finally {
  remote.client.destroy();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, remote.Bucket, remote.Prefix, native.ID)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "FILE_UPLOAD_PATH=" + root}
	for _, key := range []string{"DEPLOY_TARGET_S3_ENDPOINT", "DEPLOY_TARGET_S3_REGION", "DEPLOY_TARGET_S3_ACCESS_KEY_ID", "DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"} {
		command.Env = append(command.Env, key+"="+os.Getenv(key))
	}
	output, err := command.Output()
	var result struct{ ID string }
	if err != nil || json.Unmarshal(output, &result) != nil || result.ID == "" {
		t.Fatal("the published mirror could not finish its isolated filesystem and MinIO fixture")
	}
	locations, err := p.Locate(t.Context(), result.ID)
	if err != nil || len(locations) != 2 || locations[0].Present == nil || !*locations[0].Present ||
		locations[1].Present == nil || !*locations[1].Present || !strings.HasPrefix(locations[1].ID, remote.Prefix) {
		t.Fatal("Go did not locate both copies written by the published mirror")
	}
	old, err := p.Get(t.Context(), native.ID)
	if old != nil {
		_ = old.Close()
	}
	if !errors.Is(err, uploads.ErrMissing) || old != nil {
		t.Fatal("Go still found copies deleted by the published mirror")
	}
	if err := local.Delete(t.Context(), locations[0].ID); err != nil {
		t.Fatal("could not remove the published mirror's local test copy")
	}
	reader, err := p.Get(t.Context(), result.ID)
	if err != nil || reader == nil {
		t.Fatal("Go did not fall back to the published mirror's MinIO copy")
	}
	data, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil || string(data) != "go-published-mirror" {
		t.Fatal("Go did not read the bytes written by the published mirror")
	}
	if err := p.Delete(t.Context(), result.ID); err != nil {
		t.Fatal("Go could not delete the copies written by the published mirror")
	}
}
