package defaulthttp_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaultbonds"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type publishedFixtureFailure struct{}

func (publishedFixtureFailure) Error() string    { return "Go fixture configuration required" }
func (publishedFixtureFailure) ErrorKey() string { return "config.notConfigured" }
func (publishedFixtureFailure) StatusCode() int  { return http.StatusServiceUnavailable }

func TestPublishedExpressServerLifecycleAndResponses(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_EXPRESS_SERVER_NODE_DIR")
	if directory == "" {
		t.Skip("requires the pinned published Express server")
	}
	if !filepath.IsAbs(directory) {
		t.Fatal("use an absolute path for the Express server fixture")
	}
	const origin = "https://go-app.example.test"
	registry, err := defaultbonds.NewStandard(defaultbonds.StandardOptions{
		SecretValues: map[string]string{"JWT_SECRET": rand.Text() + rand.Text()}, Origins: []string{origin},
	})
	if err != nil {
		t.Fatal(err)
	}
	var order []string
	rawRoute := func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 1024))
		if err != nil {
			http.Error(w, "Fixture request failed", http.StatusBadRequest)
			return
		}
		httpmiddleware.WriteJSON(w, http.StatusOK, map[string]any{
			"body": string(body), "cookie": httpmiddleware.IncomingCookies(r).Unsigned["go-test"],
		})
	}
	goServer, err := defaulthttp.NewHTTPServer(t.Context(), "127.0.0.1:0", defaulthttp.Options{
		Registry: registry, Production: true, DisableLifecycle: true,
		Migrate:    func(context.Context) error { order = append(order, "migration"); return nil },
		Setup:      func(context.Context, *bond.Registry) error { order = append(order, "bonds"); return nil },
		AfterSetup: func(context.Context, *bond.Registry) error { order = append(order, "after-bonds"); return nil },
		BeforeBodyParser: func(_ context.Context, router chi.Router) error {
			order = append(order, "raw")
			router.Post("/go-raw", rawRoute)
			return nil
		},
		Mount: func(_ context.Context, router chi.Router) error {
			order = append(order, "router")
			router.Post("/go-echo", func(w http.ResponseWriter, r *http.Request) {
				httpmiddleware.WriteJSON(w, http.StatusOK, map[string]any{
					"body": httpmiddleware.ParsedBody(r).Value, "cookie": httpmiddleware.IncomingCookies(r).Unsigned["go-test"],
				})
			})
			router.Get("/go-unauthorized", func(http.ResponseWriter, *http.Request) { panic("Unauthorized.") })
			router.Get("/go-tagged", func(http.ResponseWriter, *http.Request) { panic(publishedFixtureFailure{}) })
			router.Get("/go-unexpected", func(http.ResponseWriter, *http.Request) { panic(errors.New("go-fixture-details")) })
			return nil
		},
	}, func(_ context.Context, listener *http.Server) error {
		order = append(order, "server-created")
		if listener.IdleTimeout != 65*time.Second || listener.ReadHeaderTimeout != 66*time.Second {
			return errors.New("the Go server has different listener timeouts")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", goServer.Addr)
	if err != nil {
		t.Fatal(err)
	}
	served := make(chan error, 1)
	go func() { served <- goServer.Serve(listener) }()
	t.Cleanup(func() {
		_ = goServer.Close()
		if err := <-served; !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("Go fixture did not stop normally: %v", err)
		}
	})
	goOrder, err := json.Marshal(order)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", expressServerFixture, "http://"+listener.Addr().String(), string(goOrder))
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "NODE_ENV=production", "APP_ORIGIN=" + origin, "TZ=UTC"}
	if output, err := command.Output(); err != nil {
		for _, name := range []string{"startup", "hook-order", "health", "head-health", "go-raw", "api/go-echo", "api/go-unauthorized", "api/go-tagged", "api/go-unexpected"} {
			if bytes.Contains(output, []byte("go-express-failed:"+name+"\n")) {
				t.Fatalf("the published Express server differed from the live Go fixture at %s", name)
			}
		}
		t.Fatal("the published Express server did not match the live Go fixture")
	}
}

const expressServerFixture = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {createServerFactory, registerServerCreatedHook} from '@molecule/api-server-default-express';
import {setBodyParser} from '@molecule/api-middleware-body-parser';
import {setCookieParser} from '@molecule/api-middleware-cookie-parser';
import {setCors} from '@molecule/api-middleware-cors';
import {provider as bodyParser} from '@molecule/api-middleware-body-parser-express';
import {provider as cookieParser} from '@molecule/api-middleware-cookie-parser-express';
import {provider as cors} from '@molecule/api-middleware-cors-express';
const [goOrigin,goOrder] = process.argv.slice(1);
const order = [];
let server;
registerServerCreatedHook(value=>{
  server=value; order.push('server-created');
  assert.equal(value.keepAliveTimeout,65_000); assert.equal(value.headersTimeout,66_000);
});
const router=express.Router();
router.post('/go-echo',(req,res)=>res.json({body:req.body,cookie:req.cookies['go-test']}));
router.get('/go-unauthorized',()=>{throw 'Unauthorized.';});
router.get('/go-tagged',()=>{throw Object.assign(new Error('Go fixture configuration required'),{statusCode:503,errorKey:'config.notConfigured'});});
router.get('/go-unexpected',()=>{throw new Error('go-fixture-details');});
const create=createServerFactory({
  lifecycle:{disabled:true},
  runMigrations:async()=>order.push('migration'),
  setupBonds:async()=>{
    order.push('bonds');
    setBodyParser(bodyParser); setCookieParser(cookieParser); setCors(cors);
  },
  postBondsSetup:async()=>order.push('after-bonds'),
  getRouter:async()=>{order.push('router'); return {router};},
  preBodyParser:async app=>{
    order.push('raw');
    app.post('/go-raw', async(req,res)=>{
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      res.json({body:Buffer.concat(chunks).toString('utf8'),cookie:req.cookies['go-test']});
    });
  },
});
let step='startup';
try {
  await create(0);
  if (!server.listening) await once(server,'listening');
  step='hook-order';
  assert.deepEqual(order,['migration','bonds','after-bonds','router','raw','server-created']);
  assert.deepEqual(order,JSON.parse(goOrder));
  const nodeOrigin='http://127.0.0.1:'+server.address().port;
  const headers=['X-Content-Type-Options','X-Frame-Options','X-XSS-Protection','Referrer-Policy',
    'Content-Security-Policy','Strict-Transport-Security','Access-Control-Allow-Origin','Access-Control-Allow-Credentials'];
  const request=async(base,path,method,body)=>{
    const response=await fetch(base+path,{method,body,headers:{'content-type':'application/json',origin:process.env.APP_ORIGIN,cookie:'go-test=go-cookie'}});
    const text=await response.text();
    let content=method!=='HEAD'&&response.headers.get('content-type')?.startsWith('application/json')?JSON.parse(text):text;
    if (method==='HEAD') assert.equal(content,'');
    if (path==='/health'&&method==='GET') {
      assert.equal(content.status,'ok'); assert.ok(Number.isFinite(Date.parse(content.timestamp)));
      content={status:content.status};
    }
    return {status:response.status, content, headers:headers.map(name=>response.headers.get(name))};
  };
  for (const [path,method,body,status] of [
    ['/health','GET',undefined,200],
    ['/health','HEAD',undefined,200],
    ['/go-raw','POST','go-unparsed-raw',200],
    ['/api/go-echo','POST','{"message":"go-body"}',200],
    ['/api/go-unauthorized','GET',undefined,401],
    ['/api/go-tagged','GET',undefined,503],
    ['/api/go-unexpected','GET',undefined,500],
  ]) {
    step=(method==='HEAD'?'head-':'')+path.slice(1);
    const actual=await request(goOrigin,path,method,body);
    const expected=await request(nodeOrigin,path,method,body);
    assert.equal(expected.status,status,path);
    assert.deepEqual(actual,expected,path);
  }
} catch (_) {
  console.log('go-express-failed:'+step);
  process.exitCode=1;
} finally {
  if (server?.listening) await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
}
`
