package defaultrollout

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

type rolloutTrace struct {
	Operations       []string
	Retired          []string
	RolledBack       []string
	RollbackFailures []string
	Status           string
	Failed           string
	Summary          string
}

func TestPublishedRolloutContract(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_ROLLOUT_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published default rollout provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedRollout)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var expected map[string]rolloutTrace
	if err != nil || json.Unmarshal(output, &expected) != nil {
		t.Fatal("published rollout fixture did not complete")
	}
	provider := Provider{}
	policy := deployrollout.Policy{Replicas: 3, MinHealthy: 2}
	actual := make(map[string]rolloutTrace)
	for _, name := range []string{"replace", "resume", "join-failed"} {
		fixture := newFixture("go-old-a", "go-old-b")
		if name == "resume" {
			fixture = newFixture("go-old-a", "go-old-b", "go-old-c")
		}
		if name == "join-failed" {
			fixture.fail["join/copy-1"] = errFixture
		}
		outcome, err := provider.Run(ctx, deployrollout.Options{Provider: fixture, Current: fixture.listed, Policy: policy})
		trace := rolloutTrace{Operations: operations(fixture.events), Status: string(outcome.Status)}
		for _, instance := range outcome.Retired {
			trace.Retired = append(trace.Retired, instance.ID)
		}
		if name == "join-failed" {
			aborted := expectAbort(t, err, deployrollout.Join, "copy-1")
			trace.RolledBack = aborted.RolledBack
		} else {
			if err != nil {
				t.Fatal("a synthetic rollout did not complete")
			}
			trace.Summary = DescribeRolloutResult(outcome, policy.Replicas)
		}
		actual[name] = trace
	}
	fixture := newFixture("go-a", "go-b", "go-c")
	fixture.fail["replace/go-b"], fixture.fail["restore/go-b"] = errFixture, errFixture
	_, err = provider.RunInPlace(ctx, deployrollout.InPlaceOptions{Provider: fixture})
	aborted := expectAbort(t, err, deployrollout.Replace, "go-b")
	trace := rolloutTrace{Operations: operations(fixture.events), Status: string(aborted.Step),
		Failed: aborted.FailedID, RolledBack: aborted.RolledBack}
	for _, failure := range aborted.RollbackFailures {
		trace.RollbackFailures = append(trace.RollbackFailures, failure.Instance.ID)
	}
	actual["replace-failed"] = trace
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("Go rollout operations differed from published behavior\nGo: %#v\nTypeScript: %#v", actual, expected)
	}
}

const publishedRollout = `
import {describeRolloutResult, runGrowThenShrink, runInPlace, resolveRolloutPolicy} from '@molecule/api-deploy-rollout-default';
import assert from 'node:assert/strict';
const resolved = resolveRolloutPolicy({maxUnavailable: 0}, 3);
assert.equal(resolved.minHealthy, 3);
assert.equal(resolved.drainMs, 25000);
assert.equal(resolved.readinessTimeoutMs, 120000);
const instance = id => ({id, upstreamUrl:'https://'+id+'.example.test'});
function fixture(ids, failures = []) {
  const operations = [];
  const machines = ids.map(instance);
  function note(operation, id) {
    const key = operation + '/' + id;
    operations.push(key);
    if (failures.includes(key)) throw new Error('fixture failure');
  }
  return {operations,machines,provider:{
    async list() {return machines}, async isServing() {return true},
    async create(index) {const id='copy-'+index; note('create',id); return instance(id)},
    async waitReady({id}, wait) { assert.equal(wait,120000); note('ready',id); return true },
    async join({id}) {note('join',id)}, async leave({id}) {note('leave',id)},
    async drain({id}, delay) {assert.equal(delay,25000); note('drain',id)}, async destroy({id}) {note('destroy',id)},
    async replace({id}) {note('replace',id)}, async restore({id}) {note('restore',id)},
  }};
}
const results = {};
for (const name of ['replace','resume','join-failed']) {
  const ids = name === 'resume' ? ['go-old-a','go-old-b','go-old-c'] : ['go-old-a','go-old-b'];
  const {operations,machines,provider} = fixture(ids,name === 'join-failed' ? ['join/copy-1']:[]);
  const policy = {replicas:3,minHealthy:2};
  try {
    const outcome = await runGrowThenShrink({current:machines,provider,policy});
    assert.notEqual(name,'join-failed');
    results[name] = {Status:outcome.status,Summary:describeRolloutResult(outcome,policy.replicas)};
    if (outcome.retired.length) results[name].Retired = outcome.retired.map(row=>row.id);
  } catch (error) {
    assert.equal(name,'join-failed');
    assert.equal(error.role,'join');
    results[name] = {Status:error.outcome.status,RolledBack:error.rolledBack};
  }
  if (operations.length) results[name].Operations = operations;
}
const {operations,provider} = fixture(['go-a','go-b','go-c'],['replace/go-b','restore/go-b']);
await assert.rejects(runInPlace({provider}), error => {
  results['replace-failed'] = {Operations:operations, Status:error.role, Failed:error.failed,
    RolledBack:error.rolledBack, RollbackFailures:error.rollbackFailures.map(row=>row.instance.id)};
  return error.role === 'replace';
});
process.stdout.write(JSON.stringify(results));
`
