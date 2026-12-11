package defaultbonds_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/app"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPublishedHonoDefaultAccountRoutes(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_HONO_DEFAULTS_NODE_DIR")
	if directory == "" {
		t.Skip("requires the published Hono default bonds and server")
	}
	if !filepath.IsAbs(directory) {
		t.Fatal("use an absolute path for the Hono fixture")
	}
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated Go PostgreSQL")
	}
	t.Cleanup(func() { _ = pool.Close() })
	publishedDatabase := dbtest.PostgreSQLURL(t)
	const origin = "http://127.0.0.1:5173"
	signingKey := rand.Text() + rand.Text()
	registry, err := defaultbonds.NewPortable(defaultbonds.PortableOptions{
		Pool: pool, Store: pool.(database.Stores).DataStore(),
		Env: map[string]string{"JWT_HMAC_SECRET": signingKey, "APP_ORIGIN": origin},
	})
	if err != nil {
		t.Fatal(err)
	}
	server, err := defaulthttp.New(t.Context(), defaulthttp.Options{Registry: registry, Mount: func(ctx context.Context, router chi.Router) error {
		application, err := app.MountPortableAccountRoutes(ctx, router, registry, app.Config{PasswordResetOrigin: origin})
		if err == nil {
			t.Cleanup(func() { _ = application.Close() })
		}
		return err
	}})
	if err != nil {
		t.Fatal(err)
	}
	live := httptest.NewServer(server)
	t.Cleanup(live.Close)
	const fixtureTimeout = 2 * time.Minute
	ctx, cancel := context.WithTimeout(t.Context(), fixtureTimeout)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", honoDefaultsFixture, live.URL, origin)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "APP_ORIGIN=" + origin,
		"JWT_HMAC_SECRET=" + signingKey, "GO_HONO_FIXTURE_DATABASE_URL=" + publishedDatabase}
	output, err := command.Output()
	if err != nil {
		phase := regexp.MustCompile(`(?m)^go-hono-failed:([a-z-]+)(?: ([0-9]{3}) ([0-9]{3}))?$`).FindSubmatch(output)
		if len(phase) != 0 {
			if len(phase[2]) != 0 {
				t.Fatalf("published Hono comparison failed during %s (expected HTTP %s, got HTTP %s)", phase[1], phase[2], phase[3])
			}
			t.Fatalf("published Hono comparison failed during %s", phase[1])
		}
		if ctx.Err() != nil {
			t.Fatalf("the live published Hono fixture timed out after %s: %v", fixtureTimeout, ctx.Err())
		}
		t.Fatalf("the live published Hono fixture did not complete: %v", err)
	}
	if !bytes.Contains(output, []byte("go-hono-account-routes-passed\n")) {
		t.Fatal("the Hono reference returned no successful account comparison")
	}
}

const honoDefaultsFixture = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {serve} from '@hono/node-server';
import {setupDefaultBonds,mountDefaultRoutes} from '@molecule/api-bonds-default-hono';
import {createServer} from '@molecule/api-server-default-hono';
import {createPool,createStore} from '@molecule/api-database-postgresql';
const [goURL,origin] = process.argv.slice(1);
const pool = createPool({connectionString:process.env.GO_HONO_FIXTURE_DATABASE_URL,max:2,connectionTimeoutMillis:3000});
let server;
let phase = 'packages';
let statusPair = '';
const profile = ({id,createdAt,updatedAt,...publicFields})=>publicFields;
const location = current=>current.split(';').slice(1).map(part=>part.trim().toLowerCase());
const cookieShape = cookies=>cookies.map(cookie=>[
  cookie.split('=')[0],location(cookie).filter(option=>/^(path=|httponly$|secure$|samesite=|partitioned$)/.test(option)).sort(),
]).sort(([left],[right])=>left.localeCompare(right));
const compareProfile = (name,[reference,native])=>{
  const want = profile(reference.json.props);
  const got = profile(native.json.props);
  for (const property of new Set([...Object.keys(want),...Object.keys(got)])) {
    phase = name+'-'+property.replace(/[A-Z]/g,letter=>'-'+letter.toLowerCase());
    assert.deepEqual(got[property],want[property]);
  }
};
try {
  for (const [module,version] of [
    ['@hono/node-server','2.1.11'],['@molecule/api-bonds-default-hono','1.0.0'],
    ['@molecule/api-server-default-hono','1.0.1'],['@molecule/api-database-postgresql','1.4.5'],
    ['@molecule/api-resource-user','1.12.0'],['@molecule/api-resource-device','1.3.0'],
  ]) {
    const metadata = JSON.parse(await readFile('node_modules/'+module+'/package.json','utf8'));
    assert.equal(metadata.version,version);
  }
  phase = 'schema';
  for (const [module,name] of [['user','users'],['user','usersSecrets'],['device','devices']]) {
    const schema = await readFile('node_modules/@molecule/api-resource-'+module+'/src/__setup__/'+name+'.sql','utf8');
    for (const query of schema.split(';').filter(part=>part.trim())) await pool.query(query);
  }
  phase = 'startup';
  const hono = await createServer({
    setup:()=>setupDefaultBonds({pool,store:createStore(pool),env:{APP_ORIGIN:origin,JWT_HMAC_SECRET:process.env.JWT_HMAC_SECRET}}),
    mount:mountDefaultRoutes,
  });
  server = serve({fetch:hono.fetch,port:0,hostname:'127.0.0.1'});
  if (!server.listening) await once(server,'listening');
  const endpoints = ['http://127.0.0.1:'+server.address().port,goURL];
  const sessions = ['', ''];
  const compare = async (name,method,path,status,body,withSession=false)=>{
    phase = name;
    const results = await Promise.all(endpoints.map(async (base,index)=>{
      const headers = {origin};
      if (body) headers['content-type'] = 'application/json';
      if (withSession) headers.cookie = sessions[index];
      const reply = await fetch(base+(typeof path==='string'?path:path[index]),{method,headers,body:body&&JSON.stringify(body)});
      const contentType = reply.headers.get('content-type') ?? '';
      const json = contentType.startsWith('application/json') ? await reply.json() : undefined;
      return {status:reply.status,json,text:json===undefined?await reply.text():undefined,contentType,
        cookies:reply.headers.getSetCookie(),cors:reply.headers.get('access-control-allow-origin')};
    }));
    for (const result of results) {
      statusPair = ' '+status+' '+result.status;
      assert.equal(result.status,status);
      assert.equal(result.cors,origin);
    }
    statusPair = '';
    assert.equal(results[0].json?.errorKey,results[1].json?.errorKey);
    if (results[0].text!==undefined || results[1].text!==undefined) {
      assert.equal(results[0].contentType,results[1].contentType);
      assert.equal(results[0].text,results[1].text);
    }
    return results;
  };
  const health = await compare('health','GET','/health',200);
  assert.ok(health.every(reply=>reply.json.status==='ok'&&Number.isFinite(Date.parse(reply.json.timestamp))));
  await compare('anonymous','GET','/api/users/me',401);
  await compare('invalid-signup','POST','/api/users',400,{username:'go-hono-user'});
  const nested = {user:{username:'go-hono-nested',password:'go-synthetic-password'}};
  const nestedFailure = await compare('nested-signup','POST','/api/users',400,nested);
  assert.ok(nestedFailure.every(reply=>reply.json.errorKey==='user.error.bodyNestedUnderUser'&&reply.cookies.length===0));
  const invalidUsername = await compare('nested-signup-invalid-username','POST','/api/users',400,{...nested,username:'go-invalid!'});
  assert.ok(invalidUsername.every(reply=>reply.json.errorKey==='user.error.usernameInvalid'));
  const invalidEmail = {username:'go-hono-invalid-email', email:'go-invalid-email'};
  await compare('missing-password-before-email','POST','/api/users',400,invalidEmail);
  await compare('short-password-before-email','POST','/api/users',400,{...invalidEmail,password:'short'});
  const user = {username:'go-hono-user',email:'go-hono@example.test',password:'go-hono-password'};
  const signup = await compare('signup','POST','/api/users',201,{...nested,...user});
  phase = 'signup-cookies';
  assert.deepEqual(cookieShape(signup[0].cookies),cookieShape(signup[1].cookies));
  phase = 'signup-envelope';
  for (const [index,result] of signup.entries()) sessions[index] = result.cookies.map(cookie=>cookie.split(';')[0]).join('; ');
  assert.ok(signup.every(result=>typeof result.json.props.id==='string'&&result.json.props.id.length===36));
  const accountPaths = signup.map(result=>'/api/users/'+result.json.props.id);
  assert.ok(signup.every(result=>typeof result.json.accessToken==='string'&&result.json.accessToken.length>0));
  compareProfile('signup-profile',signup);
  await compare('devices','GET','/api/devices',200,undefined,true);
  await compare('foreign-account','PATCH','/api/users/00000000-0000-4000-8000-000000000001',401,{name:'Go denied update'},true);
  await compare('profile-update','PATCH',accountPaths,200,{name:'Go Hono comparison'},true);
  const self = await compare('profile-read','GET','/api/users/me',200,undefined,true);
  compareProfile('profile-read',self);
  assert.ok(self.every(reply=>reply.json.props.name==='Go Hono comparison'&&reply.json.accessToken===undefined));
  const planPaths = accountPaths.map(path=>path+'/plan');
  await compare('plan-authentication','PATCH',planPaths,401,{planKey:''});
  await compare('missing-plan','PATCH',planPaths,400,{},true);
  await compare('unverified-upgrade','PATCH',planPaths,400,{planKey:'go-unverified-plan'},true);
  const downgrade = await compare('free-plan','PATCH',planPaths,200,{planKey:''},true);
  compareProfile('free-plan-response',downgrade);
  const plan = await compare('free-plan-persistence','GET','/api/users/me',200,undefined,true);
  compareProfile('free-plan-persistence',plan);
  assert.ok(plan.every(reply=>reply.json.props.planKey===''&&reply.json.props.planAutoRenews===false));
  const verificationPaths = accountPaths.map(path=>path+'/verify-payment/go-unconfigured');
  await compare('payment-authentication','GET',verificationPaths,401);
  const payment = await compare('unconfigured-payment','POST',verificationPaths,500,{receipt:'go-synthetic-receipt',planKey:'go-unverified-plan'},true);
  assert.ok(payment.every(reply=>reply.json.errorKey==='user.payment.verificationFailed'));
  const notice = await compare('unconfigured-payment-notification','POST','/api/users/payment-notification/go-unconfigured',500,{id:'go-synthetic-notification'});
  assert.ok(notice.every(reply=>reply.json.error==='Internal Server Error'));
  await compare('logout','POST','/api/users/logout',200,undefined,true);
  await compare('revoked-session','GET','/api/users/me',401,undefined,true);
  const rejected = await compare('invalid-login','POST','/api/users/log-in',403,{username:user.username,password:'go-wrong-password'});
  assert.ok(rejected.every(reply=>reply.cookies.length===0&&reply.json.errorKey==='user.error.invalidCredentials'));
  const login = await compare('login','POST','/api/users/log-in',200,{username:user.username,password:user.password});
  assert.deepEqual(cookieShape(login[0].cookies),cookieShape(login[1].cookies));
  compareProfile('login-profile',login);
  const longPassword = 'go-'+('x'.repeat(88))+'a';
  const longUser = {username:'go-hono-long-password',password:longPassword};
  const longSignup = await compare('long-password-signup','POST','/api/users',201,longUser);
  await compare('long-password-no-truncation','POST','/api/users/log-in',403,{...longUser,password:longPassword.slice(0,-1)+'b'});
  await compare('long-password-login','POST','/api/users/log-in',200,longUser);
  for (const [index,result] of longSignup.entries()) sessions[index] = result.cookies.map(cookie=>cookie.split(';')[0]).join('; ');
  const passwordPaths = longSignup.map(result=>'/api/users/'+result.json.props.id+'/password');
  const nextPassword = 'go-'+('y'.repeat(88))+'a';
  const changed = await compare('long-password-update','POST',passwordPaths,200,{currentPassword:longPassword,newPassword:nextPassword},true);
  assert.ok(changed.every(reply=>reply.json.success===true));
  await compare('long-password-login-after-update','POST','/api/users/log-in',200,{...longUser,password:nextPassword});
  await compare('unicode-password-signup','POST','/api/users',201,{username:'go-hono-unicode-password',password:'🔑'.repeat(4)});
  await compare('password-length-limit','POST','/api/users',400,{username:'go-hono-overlong-password',password:'x'.repeat(1025)});
  process.stdout.write('go-hono-account-routes-passed\n');
} catch {
  process.stdout.write('go-hono-failed:'+phase+statusPair+'\n');
  process.exitCode = 1;
} finally {
  if (server) await new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
  await pool.end();
}
`
