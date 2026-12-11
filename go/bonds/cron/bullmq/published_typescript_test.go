package bullmq

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/redis/go-redis/v9"
)

func TestBullMQMatchesPublishedRedisPauseAndSchedule(t *testing.T) {
	directory, endpoint := os.Getenv("MOLECULE_TEST_BULLMQ_NODE_DIR"), os.Getenv("MOLECULE_TEST_BULLMQ_REDIS_URL")
	if directory == "" || endpoint == "" {
		t.Skip("requires live Redis and the pinned TypeScript BullMQ provider")
	}
	if !filepath.IsAbs(directory) {
		t.Fatal("use an absolute path for the TypeScript BullMQ fixture")
	}
	options, err := redis.ParseURL(endpoint)
	if err != nil {
		t.Fatal("invalid configured BullMQ Redis URL")
	}
	const expression = "0 8 * * *"
	queue := "go-cron-interop-" + uuid.NewString()
	redisClient := redis.NewClient(options)
	t.Cleanup(func() {
		defer redisClient.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, prefix := range []string{"bull:" + queue + ":", queue + ":"} {
			keys := redisClient.Scan(ctx, 0, prefix+"*", 100).Iterator()
			for keys.Next(ctx) {
				if key := keys.Val(); strings.HasPrefix(key, prefix) {
					if err := redisClient.Del(ctx, key).Err(); err != nil {
						t.Error("isolated BullMQ key cleanup failed")
					}
				}
			}
			if keys.Err() != nil {
				t.Error("isolated BullMQ key scan failed")
			}
		}
	})
	const script = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createProvider} from '@molecule/api-cron-bullmq';
const {endpoint,queue,command,name,expression} = JSON.parse(readFileSync(0));
const provider = createProvider({connection:{url:endpoint},queueName:queue,timezone:'UTC'});
if (command === 'missing-cancel') {
  await assert.rejects(provider.cancel(name), /Cron job not found/);
  await new Promise(resolve=>process.stdout.write('{}',resolve));
} else if (command === 'cancel') {
  await provider.cancel(name);
  assert.deepEqual(await provider.list(),[]);
  await new Promise(resolve=>process.stdout.write('{}',resolve));
} else if (command === 'order') {
  const names = ['go-zeta','go-alpha'];
  for (const item of [...names,names[0]]) await provider.schedule(item,expression,async()=>{});
  const initial = (await provider.list()).map(job=>job.name);
  await provider.cancel(names[0]);
  await provider.schedule(names[0],expression,async()=>{});
  const afterReregister = (await provider.list()).map(job=>job.name);
  for (const item of names) await provider.cancel(item);
  await new Promise(resolve=>process.stdout.write(JSON.stringify({initial,afterReregister}),resolve));
} else {
  let runs = 0;
  assert.equal(await provider.schedule(name,expression,async()=>{runs++}),name);
  if (command === 'pause' || command === 'resume') await provider[command](name);
  await provider.runNow(name);
  const [job] = await provider.list();
  assert.equal(job.id,name);
  assert.equal(job.cron,expression);
  assert.equal(job.runCount,runs);
  assert.equal(runs,1);
  assert.ok(job.lastRun instanceof Date);
  await new Promise(resolve=>process.stdout.write(JSON.stringify({status:job.status,next:job.nextRun?.toISOString()}),resolve));
}
process.exit(0);
`
	type state struct {
		Status                   cron.Status
		Next                     time.Time
		Initial, AfterReregister []string
	}
	published := func(operation, name string) state {
		t.Helper()
		input, err := json.Marshal(map[string]string{"endpoint": endpoint, "queue": queue, "command": operation, "name": name, "expression": expression})
		if err != nil {
			t.Fatal("could not encode a synthetic cron command")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
		command.Stdin = bytes.NewReader(input)
		output, err := command.Output()
		var reply state
		if err != nil || json.Unmarshal(output, &reply) != nil {
			t.Fatalf("published BullMQ provider could not complete %s", operation)
		}
		return reply
	}
	const name = "go-mixed-runtime"
	initial := published("observe", name)
	host, portText, err := net.SplitHostPort(options.Addr)
	if err != nil {
		t.Fatal("configured Redis endpoint has no host and port")
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		t.Fatal("configured Redis endpoint has an invalid port")
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	scheme := "redis"
	if options.TLSConfig != nil {
		scheme = "rediss"
	}
	address := (&url.URL{Scheme: scheme, Host: host}).String()
	p, err := New(t.Context(), Config{RedisURL: address, QueueName: queue, NodeDir: directory,
		Connection: &RedisConnectionOptions{Port: uint16(port), Database: &options.DB,
			Username: options.Username, Password: options.Password},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close(t.Context())
	if err := p.Cancel(name); err != nil {
		t.Fatal("Go could not cancel the persisted TypeScript scheduler")
	}
	var runs int
	if id, err := p.Schedule(t.Context(), name, expression, func(context.Context) error { runs++; return nil }, cron.Options{RunOnInit: true}); err != nil || id != name || runs != 1 {
		t.Fatal("Go could not register the shared scheduler")
	}
	checkLocal := func(want state) {
		t.Helper()
		jobs, err := p.ListContext(t.Context())
		if err != nil || len(jobs) != 1 {
			t.Fatal("Go list could not refresh the shared Redis scheduler")
		}
		job := jobs[0]
		if job.Status != want.Status || !job.NextRun.Equal(want.Next) || job.RunCount != 1 || job.Expression != expression || job.LastRun.IsZero() {
			t.Fatalf("Go and TypeScript scheduler state differ: Go %s %s, TypeScript %s %s", job.Status, job.NextRun, want.Status, want.Next)
		}
	}
	if initial.Status != cron.Active || initial.Next.IsZero() {
		t.Fatal("published provider returned no future schedule")
	}
	checkLocal(initial)
	paused := published("pause", name)
	if paused.Status != cron.Paused || !paused.Next.IsZero() {
		t.Fatal("TypeScript pause did not clear the next run")
	}
	checkLocal(paused)
	if err := p.Resume(name); err != nil || published("observe", name).Status != cron.Active {
		t.Fatal("Go resume was not visible to TypeScript")
	}
	if err := p.Pause(name); err != nil || published("observe", name).Status != cron.Paused {
		t.Fatal("Go pause was not visible to TypeScript")
	}
	checkLocal(published("resume", name))
	published("cancel", name)
	if err := p.Cancel(name); err != nil {
		t.Fatal("Go could not clear its registered handler after TypeScript cancellation")
	}
	if err := p.Cancel(name); !errors.Is(err, cron.ErrNotFound) {
		t.Fatal("the canceled shared scheduler still exists")
	}
	const missing = "go-missing-scheduler"
	pendingPause := queue + ":cron-paused:" + missing
	if err := redisClient.Set(t.Context(), pendingPause, "1", 0).Err(); err != nil {
		t.Fatal("could not seed a pause marker without a local scheduler")
	}
	published("missing-cancel", missing)
	if err := p.Cancel(missing); !errors.Is(err, cron.ErrNotFound) {
		t.Fatal("unknown scheduler cancellation did not return not found")
	}
	if value, err := redisClient.Get(t.Context(), pendingPause).Result(); err != nil || value != "1" {
		t.Fatal("canceling an unknown scheduler removed its Redis pause marker")
	}
	order := published("order", name)
	const zeta, alpha = "go-zeta", "go-alpha"
	register := func(id string) {
		t.Helper()
		if _, err := p.Schedule(t.Context(), id, expression, func(context.Context) error { return nil }, cron.Options{}); err != nil {
			t.Fatal("could not register an ordered scheduler")
		}
	}
	checkOrder := func(want []string) {
		t.Helper()
		jobs, err := p.ListContext(t.Context())
		if err != nil || len(jobs) != 2 || !slices.Equal([]string{jobs[0].Name, jobs[1].Name}, want) {
			t.Fatal("Go jobs were listed in a different order than the published provider")
		}
	}
	register(zeta)
	register(alpha)
	register(zeta)
	checkOrder(order.Initial)
	if err := p.Cancel(zeta); err != nil {
		t.Fatal("could not cancel the scheduler before registering it again")
	}
	register(zeta)
	checkOrder(order.AfterReregister)
}
