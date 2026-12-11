package app

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

type publishedFirmware struct{ FirmwareID, RolloutID string }

func publishedFirmwareState(t *testing.T, dsn, owner, foreignOwner, version, rollout, target, foreign string) publishedFirmware {
	t.Helper()
	reference := os.Getenv("MOLECULE_TEST_FIRMWARE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the published TypeScript firmware and database bonds")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published TypeScript firmware fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [fixture, owner, foreignOwner, goVersion, goRollout, target, foreign] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(fixture,'node_modules','@molecule',name,'dist','index.js')));
const {setPool,setStore} = await load('api-database');
const {createPool,createStore} = await load('api-database-postgresql');
const {
  createFirmwareForOwner, createRolloutForOwner, getFirmwareForOwner, listFirmwareForOwner,
  listRolloutsForOwner, publishFirmwareForOwner, recordRolloutDeviceStatus, updateFirmwareForOwner,
} = await load('api-resource-firmware');
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
try {
  const shared = await getFirmwareForOwner(owner,goVersion.toUpperCase());
  assert.equal(shared.version,'go-v2');
  assert.equal(shared.status,'published');
  assert.equal(new Date(shared.released_at).toISOString(),new Date(shared.updated_at).toISOString());
  const rollouts = await listRolloutsForOwner(owner,{firmware_id:goVersion.toUpperCase(),status:'canceled'});
  assert.equal(rollouts.length,1);
  assert.equal(rollouts[0].id,goRollout);
  assert.equal(rollouts[0].completed_count,2);
  assert.equal(rollouts[0].failed_count,0);
  assert.equal(rollouts[0].progress_percent,100);
  assert.deepEqual(await listRolloutsForOwner(foreignOwner,{firmware_id:goVersion}),[]);
  const draft = await createFirmwareForOwner(owner,{version:'go-reference-next',device_type:'go-target'});
  assert.equal(draft.status,'draft');
  assert.equal(draft.released_at,null);
  const noted = await updateFirmwareForOwner(owner,draft.id,{release_notes:'go-reference-note',version:'go-ignored'});
  assert.equal(noted.release_notes,'go-reference-note');
  assert.equal(noted.version,draft.version);
  const before = await createRolloutForOwner(owner,{firmware_id:draft.id,device_ids:[target]});
  assert.deepEqual(before,{ok:false,reason:'not_published'});
  const release = await publishFirmwareForOwner(owner,draft.id);
  assert.equal(new Date(release.released_at).toISOString(),new Date(release.updated_at).toISOString());
  const filtered = await listFirmwareForOwner(owner,{device_type:'go-target',status:'published'});
  assert.deepEqual(filtered.map(row=>row.id),[release.id]);
  const noTargets = await createRolloutForOwner(owner,{firmware_id:release.id,fleet_id:'go-invalid-fleet'});
  assert.deepEqual(noTargets,{ok:false,reason:'no_targets'});
  const created = await createRolloutForOwner(owner,{firmware_id:release.id,fleet_id:'go-invalid-fleet',device_ids:[target.toUpperCase(),foreign,target]});
  assert.equal(created.ok,true);
  assert.deepEqual(created.targets,[target]);
  assert.equal(created.rollout.target_count,1);
  assert.equal(created.rollout.fleet_id,null);
  const report = {rolloutId:created.rollout.id.toUpperCase(),deviceId:target.toUpperCase(),status:'in_progress'};
  assert.deepEqual(await recordRolloutDeviceStatus({...report,ownerId:foreignOwner}),{ok:false,reason:'task_not_found'});
  assert.deepEqual(await recordRolloutDeviceStatus({...report,ownerId:owner}),{ok:true});
  process.stdout.write(JSON.stringify({FirmwareID:release.id,RolloutID:created.rollout.id}));
} finally {
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, owner, foreignOwner, version, rollout, target, foreign)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	wire, err := command.Output()
	var result publishedFirmware
	if err != nil || json.Unmarshal(wire, &result) != nil || !isID(result.FirmwareID) || !isID(result.RolloutID) {
		t.Fatal("the published firmware package did not complete its isolated database checks")
	}
	return result
}
