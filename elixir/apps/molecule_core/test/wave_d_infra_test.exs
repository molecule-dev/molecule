defmodule Molecule.WaveDInfraTest do
  use ExUnit.Case

  alias Molecule.CodeSandbox.{Docker, E2B, Flyio, FlyioSprites}
  alias Molecule.Compliance.GDPR
  alias Molecule.Content.Markdown
  alias Molecule.Cron.{BullMQ, NodeCron}
  alias Molecule.Database.{D1, DuckDB, MotherDuck, PGlite}
  alias Molecule.DeployRollout.{Default, Fly, Sandbox}
  alias Molecule.DeployTarget.S3
  alias Molecule.MockServer
  alias Molecule.ModelHosting.{CloudRun, Koyeb, Modal, Runpod}
  alias Molecule.ModelHosting.Docker, as: MHDocker
  alias Molecule.MultiTenancy.Schema
  alias Molecule.Paracrine.FileStore
  alias Molecule.Permissions.Casbin
  alias Molecule.ProjectArchive.ExternalState
  alias Molecule.ProjectArchive.ObjectStorage
  alias Molecule.Queue.{Redis, SQS}
  alias Molecule.Realtime.{SSE, SocketIO, Yjs}
  alias Molecule.Reporting.Database, as: ReportingDB
  alias Molecule.Scheduler.{Cloudflare, PostgreSQL}
  alias Molecule.Scheduler.Default, as: SchedDefault
  alias Molecule.Search.{Elasticsearch, Postgres, SQLite}
  alias Molecule.Staging.DockerCompose
  alias Molecule.Testing
  alias Molecule.Workflow.Database, as: WorkflowDB

  setup_all do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/wave-d-infra.mjs", __DIR__)])

    %{ref: Jason.decode!(raw)}
  end

  test "1-4. Code sandboxes (docker, e2b, flyio, flyio-sprites) match published npm contracts", %{
    ref: ref
  } do
    r = ref["sandboxes"]
    assert Docker.name() == r["docker"]["name"]
    assert Docker.hosting_capabilities() == r["docker"]["caps"]

    assert_raise RuntimeError, ~r/plain-TCP/, fn ->
      Docker.resolve_endpoint(docker_host: "tcp://127.0.0.1:2375", node_env: "production")
    end

    payload = Docker.build_create_payload([], %{"projectId" => "p1"})
    assert payload["HostConfig"]["CapDrop"] == ["ALL"]
    assert payload["HostConfig"]["SecurityOpt"] == ["no-new-privileges"]

    assert E2B.name() == r["e2b"]["name"]
    assert E2B.hosting_capabilities() == r["e2b"]["caps"]
    assert E2B.bare_snapshot_name("team/snap:v1") == "snap"

    assert E2B.classify_egress_probe(%{
             allowed: "200",
             denied_domain: "000",
             denied_ip: "",
             policy_applied: true
           }) ==
             "filtered"

    assert Flyio.name() == r["flyio"]["name"]
    assert Flyio.hosting_capabilities() == r["flyio"]["caps"]
    assert Flyio.app_name_for_project("mol-sandbox", "My_App 42!") == r["flyio"]["appName"]

    assert_raise RuntimeError, ~r/Invalid Fly sandbox id/, fn ->
      Flyio.parse_sandbox_id("no-colon")
    end

    assert Flyio.parse_egress_allowed_ports("443,udp:53") == [
             %{"protocol" => "tcp", "port" => 443},
             %{"protocol" => "udp", "port" => 53}
           ]

    assert FlyioSprites.name() == r["sprites"]["name"]
    assert FlyioSprites.sprite_name_for("mol-", "My App!") == r["sprites"]["spriteName"]

    assert [
             FlyioSprites.map_sprite_status("running"),
             FlyioSprites.map_sprite_status("warm"),
             FlyioSprites.map_sprite_status("cold"),
             FlyioSprites.map_sprite_status("other")
           ] == r["sprites"]["statuses"]
  end

  test "5-9. Model hosting (cloud-run, docker, koyeb, modal, runpod) match published npm contracts",
       %{ref: ref} do
    r = ref["modelHosting"]
    assert CloudRun.name() == r["cloudRun"]["name"]
    assert CloudRun.capabilities() == r["cloudRun"]["caps"]

    assert_raise RuntimeError, ~r/client_email/, fn ->
      CloudRun.parse_service_account_key("{}")
    end

    assert MHDocker.name() == r["docker"]["name"]
    assert MHDocker.capabilities() == r["docker"]["caps"]
    assert MHDocker.split_image("localhost:5000/repo/img:v2") == {"localhost:5000/repo/img", "v2"}

    assert Koyeb.name() == r["koyeb"]["name"]
    assert Koyeb.capabilities() == r["koyeb"]["caps"]
    assert Koyeb.instance_type_for([], %{"kind" => "gpu", "minVramGb" => 24}) == "gpu-nvidia-l4"

    assert Modal.name() == r["modal"]["name"]
    assert Modal.capabilities() == r["modal"]["caps"]
    assert Modal.endpoint_url("demo-ws", "llm") == "https://demo-ws--llm.modal.run"

    est =
      Modal.estimate(
        %{
          "name" => "demo-llm",
          "image" => "vllm/vllm:latest",
          "port" => 8000,
          "healthPath" => "/health",
          "region" => "us",
          "accelerator" => %{"kind" => "gpu", "model" => "L4", "minVramGb" => 24},
          "scaling" => %{"minInstances" => 1, "maxInstances" => 2, "idleTimeoutSeconds" => 60},
          "access" => "public",
          "command" => ["vllm", "serve"]
        },
        %{"requestsPerDay" => 100, "busyMsPerRequest" => 500}
      )

    assert est["currency"] == r["modal"]["est"]["currency"]
    assert_in_delta est["monthly"], r["modal"]["est"]["monthly"], 0.05

    assert Runpod.name() == r["runpod"]["name"]
    assert Runpod.capabilities() == r["runpod"]["caps"]
    assert Runpod.gpu_ids_for(%{"kind" => "gpu", "minVramGb" => 24}) == "AMPERE_24,ADA_24"
  end

  test "10-16. Deploy rollout, S3 deploy target, staging compose, testing, and mock-server match npm",
       %{ref: ref} do
    r = ref["deployStagingTesting"]
    pol = Default.resolve_rollout_policy(%{"replicas" => 3, "maxUnavailable" => 1})
    assert pol["minHealthy"] == r["drDefault"]["pol"]["minHealthy"]
    assert pol["drainMs"] == r["drDefault"]["pol"]["drainMs"]

    assert Default.describe_rollout_result(%{
             "upstreams" => [%{"id" => "a"}, %{"id" => "b"}],
             "retired" => [%{"id" => "old1"}]
           }) ==
             r["drDefault"]["desc"]

    assert Fly.parse_fly_duration_ms("1m30s") == r["drFly"]["flyDur"]

    machines =
      Fly.parse_fly_machine_list(
        Jason.encode!([
          %{
            "id" => "0123456789abcd",
            "state" => "started",
            "instance_id" => "v1",
            "config" => %{
              "image" => "reg/app:1",
              "services" => [%{"checks" => [%{"grace_period" => "15s"}]}]
            }
          }
        ])
      )

    assert machines == r["drFly"]["flyMachines"]
    assert Fly.assert_homogeneous_fly_machines("my-app", machines) == r["drFly"]["homo"]

    assert String.contains?(Sandbox.sigterm_node_processes_command(5000), "kill -TERM") ==
             r["drSandbox"]["hasKillTerm"]

    assert [
             S3.content_type_for("/index.html"),
             S3.content_type_for("/app.wasm"),
             S3.content_type_for("/data.unknown")
           ] ==
             r["dtS3"]["s3Mime"]

    assert [
             S3.invalid_site_path("no-slash") != nil,
             S3.invalid_site_path("/a/../b") != nil,
             S3.invalid_site_path("/ok.js")
           ] ==
             r["dtS3"]["s3Invalid"]

    {:ok, store} = Agent.start_link(fn -> %{} end)

    s3_client = %{
      head: fn k -> if Agent.get(store, &Map.has_key?(&1, k)), do: :exists, else: :missing end,
      put: fn k, body, _ct, _hdrs ->
        Agent.update(store, &Map.put(&1, k, body))
        :ok
      end,
      delete: fn k ->
        Agent.update(store, &Map.delete(&1, k))
        :ok
      end
    }

    dep =
      S3.deploy([s3_client: s3_client], %{
        "siteId" => "site-1",
        "releaseId" => "rel-1",
        "files" => [%{"path" => "/index.html", "body" => "<h1>hi</h1>"}]
      })

    assert dep["manifest"]["format"] == "molecule-static-site/1"
    Agent.stop(store)

    assert DockerCompose.name() == r["stgCompose"]["name"]
    art = DockerCompose.generate_api_deployment_artifacts(%{"port" => 4000})
    assert is_binary(art["Dockerfile"]) == r["stgCompose"]["hasDockerfile"]

    assert String.contains?(DockerCompose.generate_nginx_conf(), "try_files") ==
             r["stgCompose"]["nginxHasSpa"]

    uf = Testing.create_user_fixture(%{"name" => "Ada"})
    assert is_binary(uf["email"]) == r["testing"]["hasUserEmail"]
    assert uf["name"] == r["testing"]["userName"]

    cache = Testing.create_mock_cache()
    cache.set.("k", "v", tags: ["t1"])
    assert cache.get.("k") == "v"
    cache.invalidate_tag.("t1")
    assert cache.get.("k") == nil
    cache.stop.()

    assert MockServer.seed_from_path("blog", "/api/posts") == r["mockServer"]["mockSeed"]
    assert MockServer.to_api_path("/posts") == r["mockServer"]["mockApiPath"]

    assert [MockServer.parse_state("empty"), MockServer.parse_state("bogus")] ==
             r["mockServer"]["mockState"]
  end

  test "17-20. Database engines (d1, duckdb, motherduck, pglite) match published npm contracts",
       %{ref: ref} do
    r = ref["dbEngines"]
    assert D1.sql_capabilities() == r["d1"]["caps"]
    assert_raise RuntimeError, ~r/D1 provider/, fn -> D1.create_pool([]) end

    binding = %{
      prepare: fn sql ->
        %{
          bind: fn params ->
            %{all: fn -> %{"results" => [%{"sql" => sql, "p" => params}]} end}
          end
        }
      end
    }

    qres = D1.query([database: binding], "SELECT $2, $1", ["a", true])
    assert hd(qres["rows"]) == %{"sql" => "SELECT ?, ?", "p" => [1, "a"]}

    assert DuckDB.sql_capabilities() == r["duckdb"]["caps"]

    assert DuckDB.translate_ddl_to_duckdb(
             ~s|CREATE UNIQUE INDEX idx_u ON "t" ("email") WHERE "deleted" IS NULL;|
           ) ==
             ~s|CREATE UNIQUE INDEX idx_u ON "t" ((CASE WHEN ("deleted" IS NULL) THEN ("email") END));|

    assert MotherDuck.sql_capabilities() == r["motherduck"]["caps"]
    assert_raise RuntimeError, ~r/MOTHERDUCK_TOKEN/, fn -> MotherDuck.resolve_config([]) end

    assert PGlite.sql_capabilities() == r["pglite"]["caps"]
    assert PGlite.idempotent_pg_error?("42P07")

    assert_raise RuntimeError, ~r/Use pool\.connect/, fn ->
      PGlite.guard_standalone_begin!("BEGIN;")
    end
  end

  test "21-28. Project archive object-storage (v3 SHA-256) and 7 external-state bonds match npm",
       %{ref: ref} do
    r = ref["archives"]
    {:ok, mem} = Agent.start_link(fn -> %{} end)

    uploads = %{
      upload: fn %{"content" => bytes} ->
        id = "obj-1"
        Agent.update(mem, &Map.put(&1, id, bytes))
        %{"id" => id}
      end,
      get_file: fn id -> Agent.get(mem, &Map.get(&1, id)) end,
      delete_file: fn id -> Agent.update(mem, &Map.delete(&1, id)) end
    }

    archived =
      ObjectStorage.archive([uploads: uploads, verify_on_archive: true], %{
        "projectId" => "proj-1",
        "createdAt" => r["obj"]["createdAt"],
        "parts" => [
          %{
            "path" => "src/index.ts",
            "content" => "export const x = 1\n",
            "mode" => 0o644,
            "kind" => "code"
          }
        ]
      })

    # Exact byte-level v3 framed SHA-256 partsDigest parity with published npm!
    assert archived["manifest"]["formatVersion"] == r["obj"]["formatVersion"]
    assert archived["manifest"]["parts"]["count"] == r["obj"]["count"]
    assert archived["manifest"]["parts"]["bytes"] == r["obj"]["bytes"]
    assert archived["manifest"]["parts"]["sha256"] == r["obj"]["sha256"]
    assert archived["verification"]["digestMatched"] == true

    restored = ObjectStorage.restore([uploads: uploads], %{"storageId" => archived["storageId"]})
    assert hd(restored["parts"])["content"] == r["obj"]["restoredContent"]
    Agent.stop(mem)

    assert ExternalState.D1.kind() == r["d1Kind"]
    assert ExternalState.DuckDB.kind() == r["duckdbKind"]
    assert ExternalState.MotherDuck.kind() == r["motherduckKind"]
    assert ExternalState.MotherDuck.normalize_db_name!("md:analytics") == "analytics"

    mc = ExternalState.MySQL.parse_connection("mysql://root:pw@db.local:3306/appdb")
    assert ExternalState.MySQL.kind() == r["mysql"]["kind"]
    assert mc["database"] == r["mysql"]["database"]
    assert mc["env"]["MYSQL_PWD"] == "pw" == r["mysql"]["hasPwdEnv"]

    pc = ExternalState.PostgreSQL.parse_connection("postgresql://pguser:pw@db.local:5432/appdb")
    assert ExternalState.PostgreSQL.kind() == r["pg"]["kind"]
    assert pc["database"] == r["pg"]["database"]
    assert pc["env"]["PGHOST"] == r["pg"]["pgHost"]

    assert ExternalState.SQLite.kind() == r["sqliteKind"]
    assert ExternalState.PGlite.kind() == r["pglite"]["kind"]
    assert ExternalState.PGlite.dump_format() == r["pglite"]["dumpFormat"]
  end

  test "29-35. Queues (redis, sqs), cron (bullmq, node-cron), and schedulers match published npm",
       %{ref: ref} do
    r = ref["queuesCronSched"]
    assert r["qRedisHasCreate"]
    assert r["qSqsHasCreate"]

    {:ok, rq} = Redis.start_link()

    mid =
      Redis.send_message(rq, "jobs", %{
        "body" => %{"hello" => "world"},
        "attributes" => %{"prio" => 1}
      })

    assert is_binary(mid)
    [msg] = Redis.receive_messages(rq, "jobs")
    assert msg["body"] == %{"hello" => "world"}
    assert msg["attributes"] == %{"prio" => 1}
    msg["ack"].()
    assert Redis.size(rq, "jobs") == 0
    Redis.close(rq)

    sqs_plug = fn conn ->
      target = List.first(Plug.Conn.get_req_header(conn, "x-amz-target")) || ""
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/x-amz-json-1.0")

      resp =
        case target do
          "AmazonSQS.CreateQueue" ->
            %{"QueueUrl" => "http://sqs.local/000/orders.fifo"}

          "AmazonSQS.SendMessage" ->
            %{"MessageId" => "m-1"}

          "AmazonSQS.ReceiveMessage" ->
            %{
              "Messages" => [
                %{
                  "MessageId" => "m-1",
                  "ReceiptHandle" => "rh-1",
                  "Body" => ~s({"x":1}),
                  "Attributes" => %{"ApproximateReceiveCount" => "1"}
                }
              ]
            }

          _ ->
            %{}
        end

      Plug.Conn.send_resp(conn, 200, Jason.encode!(resp))
    end

    {:ok, sq} = SQS.start_link(endpoint: "http://sqs.local/", plug: sqs_plug)
    assert String.ends_with?(SQS.create_queue(sq, "orders", %{"fifo" => true}), ".fifo")

    assert SQS.send_message(sq, "orders.fifo", %{"body" => %{"x" => 1}, "groupId" => "g1"}) ==
             "m-1"

    [smsg] = SQS.receive_messages(sq, "orders.fifo")
    assert smsg["body"] == %{"x" => 1}
    smsg["ack"].()
    Agent.stop(sq)

    assert_raise RuntimeError, r["cronBullmqBadUrl"], fn ->
      BullMQ.validate_connection_url!("http://bad")
    end

    {:ok, bq} = BullMQ.start_link()
    BullMQ.schedule(bq, "hourly", "0 * * * *", fn -> :ok end)
    BullMQ.pause(bq, "hourly")
    assert hd(BullMQ.list(bq))["status"] == "paused"
    BullMQ.close(bq)

    {:ok, nc} = NodeCron.start_link()

    assert_raise RuntimeError, r["cronNode"]["badCronExpr"], fn ->
      NodeCron.schedule(nc, "bad", "not-a-cron", fn -> :ok end)
    end

    {:ok, runs} = Agent.start_link(fn -> 0 end)

    id =
      NodeCron.schedule(nc, "demo", "0 * * * *", fn -> Agent.update(runs, &(&1 + 1)) end, %{
        "maxRuns" => 1
      })

    NodeCron.run_now(nc, id)
    assert Agent.get(runs, & &1) == r["cronNode"]["ncRuns"]
    assert_raise RuntimeError, fn -> NodeCron.run_now(nc, id) end
    Agent.stop(runs)
    NodeCron.close(nc)

    {:ok, cf} = Cloudflare.start_link()
    {:ok, cf_c} = Agent.start_link(fn -> 0 end)

    Cloudflare.schedule(cf, %{
      "name" => "t1",
      "intervalMs" => 1000,
      "handler" => fn -> Agent.update(cf_c, &(&1 + 1)) end
    })

    Cloudflare.start(cf)
    [st] = Cloudflare.run_due_tasks(cf)
    assert Agent.get(cf_c, & &1) == r["schedCf"]["cfRuns"]
    assert st["totalRuns"] == r["schedCf"]["totalRuns"]
    assert st["nextRunAt"] == r["schedCf"]["nextRunAt"]
    Agent.stop(cf_c)
    Agent.stop(cf)

    {:ok, sd} = SchedDefault.start_link(stagger_ms: 0)

    assert_raise ArgumentError, r["schedDef"]["badInterval"], fn ->
      SchedDefault.schedule(sd, %{"name" => "bad", "intervalMs" => 0, "handler" => fn -> :ok end})
    end

    Agent.stop(sd)

    if r["schedPg"]["pgKey"] do
      assert PostgreSQL.advisory_key_for_task("nightly-rollup") == r["schedPg"]["pgKey"]
    end

    assert PostgreSQL.hold_window_ms(1000) == 900
  end

  test "36-48. Realtime, search, compliance, content, multi-tenancy, paracrine, casbin, reporting, workflow match npm",
       %{ref: ref} do
    r = ref["realtimeSearchCore"]
    assert r["rtSioHasCreate"]
    assert r["rtSseHasCreate"]

    {:ok, sio} = SocketIO.start_link()
    SocketIO.connect_client(sio, "c1")
    SocketIO.on(sio, :join_request, fn req -> req["room"] == "ok" end)
    assert :allow == SocketIO.handle_protocol_join(sio, "c1", %{"room" => "ok"})
    assert {:denied, "denied"} == SocketIO.handle_protocol_join(sio, "c1", %{"room" => "no"})
    SocketIO.close(sio)

    {:ok, sse} = SSE.start_link()
    assert SSE.format_sse_frame("ping", %{"ok" => true}) == "event: ping\ndata: {\"ok\":true}\n\n"

    assert_raise RuntimeError, ~r/does not exist/, fn ->
      SSE.broadcast(sse, "missing", "ev", %{})
    end

    SSE.close(sse)

    {:ok, yjs} = Yjs.start_link()
    yroom = Yjs.create_room(yjs, "doc-1")
    Yjs.join_room(yjs, yroom.id, "c1")

    assert_raise RuntimeError, r["rtYjs"]["yBadData"], fn ->
      Yjs.broadcast(yjs, yroom.id, "yjs:update", 123)
    end

    assert length(Yjs.pending(yjs)) == r["rtYjs"]["yPend"]
    Yjs.close(yjs)

    assert_raise RuntimeError, ~r/filterableFields/, fn ->
      Elasticsearch.create_index([], "items", %{
        "fields" => %{"title" => %{"type" => "text"}},
        "filterableFields" => ["title"]
      })
    end

    assert Postgres.build_ts_query("hello world") == "'hello':* & 'world':*"

    idx = "test_s_" <> Integer.to_string(:erlang.unique_integer([:positive]))
    SQLite.index_doc(idx, "d1", %{"title" => "Elixir Phoenix runtime"})
    hits = SQLite.search(idx, %{"text" => "Phoenix"})
    assert length(hits["hits"]) == 1
    assert hd(hits["hits"])["id"] == "d1"
    SQLite.delete_index(idx)

    {:ok, gdpr} =
      GDPR.start_link(
        data_collectors: [
          %{
            "category" => "profile",
            "collect" => fn u -> %{"id" => u} end,
            "delete" => fn _ -> :ok end
          }
        ]
      )

    GDPR.set_consent(gdpr, "u1", %{"purpose" => "marketing", "granted" => true})
    exp = GDPR.export_user_data(gdpr, "u1")
    del = GDPR.delete_user_data(gdpr, "u1", %{"categories" => ["profile", "billing"]})
    assert is_map(exp["data"]["profile"]) == r["gdpr"]["hasProfile"]
    assert del["status"] == r["gdpr"]["delStatus"]
    assert del["deletedCategories"] == r["gdpr"]["delCats"]
    assert del["retainedCategories"] == r["gdpr"]["retCats"]
    Agent.stop(gdpr)

    parsed =
      Markdown.parse(%{
        "path" => "posts/hello.md",
        "source" => "---\nslug: hello-world\ntitle: Hello\ndraft: false\n---\n\nBody text"
      })

    assert parsed["slug"] == r["contentMd"]["slug"]
    assert parsed["title"] == r["contentMd"]["title"]
    assert parsed["body"] == r["contentMd"]["body"]

    assert_raise RuntimeError, ~r/setTenant\(\) called outside/, fn -> Schema.set_tenant("t1") end

    assert Schema.run_with_tenant("t-alpha", fn -> Schema.get_tenant() end) ==
             r["mtSchema"]["insideVal"]

    {:ok, pf} = FileStore.start_link()

    sent =
      FileStore.send_message(pf, %{
        "from" => "agent-a",
        "to" => "agent-b",
        "subject" => "hi",
        "body" => "hello"
      })

    assert length(FileStore.pending(pf, "agent-b")) == r["paracrine"]["pendingCount"]

    assert length(FileStore.receive_messages(pf, %{"for" => "agent-b", "unreadOnly" => true})) ==
             r["paracrine"]["recvBefore"]

    FileStore.ack(pf, sent["id"], "agent-b")

    assert length(FileStore.receive_messages(pf, %{"for" => "agent-b", "unreadOnly" => true})) ==
             r["paracrine"]["recvAfter"]

    FileStore.close(pf)

    {:ok, cas} = Casbin.start_link()

    Casbin.create_role(cas, %{
      "name" => "editor",
      "permissions" => [%{"action" => "write", "resource" => "post"}]
    })

    Casbin.assign(cas, "alice", "editor")

    assert [
             Casbin.can?(cas, "alice", "write", "post"),
             Casbin.can?(cas, "alice", "delete", "post")
           ] == r["casbin"]["casCan"]

    assert_raise RuntimeError, r["casbin"]["casAbacErr"], fn ->
      Casbin.add_permission(cas, "editor", %{
        "action" => "edit",
        "resource" => "post",
        "conditions" => %{"owner" => true}
      })
    end

    assert_raise RuntimeError, r["casbin"]["casScopeErr"], fn ->
      Casbin.assign(cas, "alice", "editor", "org:1")
    end

    Agent.stop(cas)

    csv = ReportingDB.export_rows([%{"name" => "=SUM(A1)", "total" => 42}], "csv")
    assert String.contains?(csv, "'=SUM(A1)")
    assert ReportingDB.schedule_due?("0 9 * * *", ~U[2026-04-01 09:00:00Z])

    {:ok, wfp} = WorkflowDB.start_link()

    wf =
      WorkflowDB.create_workflow(wfp, %{
        "name" => "order",
        "initialState" => "draft",
        "states" => %{
          "draft" => %{
            "transitions" => %{"submit" => %{"target" => "submitted", "guard" => "hasItems"}}
          },
          "submitted" => %{"transitions" => %{}}
        }
      })

    WorkflowDB.register_guard(wfp, "hasItems", fn ctx -> (ctx["data"]["items"] || 0) > 0 end)
    inst = WorkflowDB.start_instance(wfp, wf["id"], %{"items" => 0})

    assert_raise WorkflowDB.GuardRejectedError, fn ->
      WorkflowDB.transition(wfp, inst["id"], "submit")
    end

    updated = WorkflowDB.transition(wfp, inst["id"], "submit", %{"items" => 2})
    assert updated["state"] == "submitted"
    assert length(WorkflowDB.get_history(wfp, inst["id"])) == 1
    Agent.stop(wfp)
  end
end
