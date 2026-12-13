defmodule Molecule.WaveBAiOcrTest do
  use ExUnit.Case

  alias Molecule.AgentRuntime.{ClaudeCode, Pi}
  alias Molecule.AiAgents.LLM, as: AgentsLLM
  alias Molecule.AiEmbeddings.{EmbeddingGemma, Local}
  alias Molecule.AiImageGeneration.{OpenAI, Stability, VllmOmni}
  alias Molecule.AiSpeech.{Audio8, Confucius4, LLM, NemoSpeech, PCM, Whistle}
  alias Molecule.AiTools
  alias Molecule.AiTranslation.{Amazon, Bergamot, Madlad}
  alias Molecule.AiVectorStore.Pinecone
  alias Molecule.AiVideoGeneration.{Kandinsky, Ltx}
  alias Molecule.AiWorkflowEngine
  alias Molecule.Ocr.{TeleOcr, Tesseract, Textract}

  defmodule FakeAI do
    def chat(fun, params), do: fun.(params)
  end

  defp make_wav(samples, sample_rate) do
    PCM.encode_wav(samples, sample_rate)
  end

  defp json_plug(status, body, extra_headers \\ []) do
    fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)

      send(
        self(),
        {:http_req, conn.method, conn.request_path, conn.query_string, conn.req_headers, raw}
      )

      conn =
        Enum.reduce([{"content-type", "application/json"} | extra_headers], conn, fn {k, v}, c ->
          Plug.Conn.put_resp_header(c, k, v)
        end)

      Plug.Conn.send_resp(conn, status, if(is_binary(body), do: body, else: Jason.encode!(body)))
    end
  end

  setup_all do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/wave-b-ai-ocr.mjs", __DIR__)])

    %{ref: Jason.decode!(raw)}
  end

  test "1. @molecule/api-ai-tools matches published npm contract", %{ref: ref} do
    r = ref["aiTools"]
    assert Enum.sort(AiTools.tool_names()) == Enum.sort(r["toolNames"])
    assert AiTools.shell_quote("a'b") == r["shellQuote"]

    assert AiTools.redact_secrets(
             ~s(API_KEY=sk-secret123\nauthor=alice\n{"password": "current-password", "apiKey": "tok123"})
           ) == r["redactSecrets"]

    assert AiTools.redact_secrets_in_code(
             ~s(export DB_PASSWORD=secret1\nconst apiKeys = "API keys"\n)
           ) ==
             r["redactSecretsInCode"]

    assert [
             AiTools.is_env_file_path?(".env"),
             AiTools.is_env_file_path?(".env.local"),
             AiTools.is_env_file_path?("src/app.ts")
           ] == r["isEnv"]

    assert [
             AiTools.added_redaction_mask?("x='[REDACTED]'", "x='a'"),
             AiTools.added_redaction_mask?("x='[REDACTED]'", "x='[REDACTED]'")
           ] == r["addedMask"]

    assert [
             AiTools.is_outside_root?("../etc/passwd", "/workspace"),
             AiTools.is_outside_root?("src/a.ts", "/workspace")
           ] == r["isOutside"]

    assert AiTools.diff_line_count(["a", "b", "c"], ["a", "x", "c", "d"]) == r["diff"]
    assert AiTools.expand_brace_glob("*.{ts,tsx}") == r["braceGlob"]
    assert AiTools.check_blocked_command("env") != nil == r["blockedEnv"]
    assert AiTools.render_small_file("alpha\nbeta") == "1: alpha\n2: beta"

    {:ok, norm} =
      AiTools.normalize_tool_input(AiTools.tool_schemas()["read_file"], %{"filePath" => "a.txt"})

    assert norm["path"] == r["normalizedPath"]

    assert AiTools.missing_param_error(AiTools.tool_schemas()["write_file"], %{"foo" => 1}, [
             "path",
             "content"
           ]) ==
             r["missingErr"]

    cat =
      AiTools.create_deferred_tool_catalog(%{
        available: fn ->
          [
            %{"name" => "read_file", "description" => "Read a file.", "parameters" => %{}},
            %{
              "name" => "git_push",
              "description" => "Push commits. More text.",
              "parameters" => %{}
            }
          ]
        end,
        initial_names: ["read_file"]
      })

    assert Enum.map(cat.select.(), & &1["name"]) == r["beforeSelect"]
    assert cat.loader.()["execute"].(%{"names" => ["git_push"]}) == r["loadRes"]
    assert Enum.map(cat.select.(), & &1["name"]) == r["afterSelect"]
    cat.stop.()

    # Local backend + real tool execution
    tmp = Path.join(System.tmp_dir!(), "mol-aitools-#{:erlang.unique_integer([:positive])}")
    File.mkdir_p!(tmp)

    try do
      backend = AiTools.create_local_backend(tmp)
      tools = Map.new(AiTools.build_tools(backend), &{&1["name"], &1})

      wres =
        tools["write_file"]["execute"].(%{"path" => "hello.txt", "content" => "one\ntwo\nthree"})

      assert wres["ok"] == true
      assert wres["totalLines"] == 3

      eres =
        tools["edit_file"]["execute"].(%{
          "path" => "hello.txt",
          "old_string" => "two",
          "new_string" => "TWO"
        })

      assert eres["ok"] == true
      rres = tools["read_file"]["execute"].(%{"path" => "hello.txt"})
      assert rres["content"] == "one\nTWO\nthree"
      pres = tools["save_plan"]["execute"].(%{"name" => "Launch", "content" => "- [ ] ship"})
      assert pres["ok"] == true
    after
      File.rm_rf!(tmp)
    end
  end

  test "2. @molecule/api-ai-workflow-engine matches published npm contract", %{ref: ref} do
    r = ref["workflowEngine"]

    engine =
      AiWorkflowEngine.create_workflow_engine(%{
        triggers: %{"webhook" => fn ctx -> %{"user" => ctx["name"], "score" => 85} end},
        actions: %{
          "notify" => fn params -> %{"sentTo" => params["target"], "msg" => params["text"]} end
        }
      })

    run_ok =
      engine.execute.(%{
        "trigger" => "webhook",
        "triggerInput" => %{"name" => "Ada"},
        "steps" => [
          %{"type" => "condition", "expression" => ~s($.score >= 80 && $.user === "Ada")},
          %{
            "type" => "action",
            "action" => "notify",
            "params" => %{"target" => "${$.user}", "text" => "Score ${$.score}"},
            "output" => "delivery.result"
          }
        ]
      })

    assert run_ok == r["runOk"]

    run_skip =
      engine.execute.(%{
        "trigger" => "webhook",
        "triggerInput" => %{"name" => "Ada"},
        "steps" => [
          %{"type" => "condition", "expression" => "$.score < 50"},
          %{
            "type" => "action",
            "action" => "notify",
            "params" => %{"target" => "x", "text" => "y"}
          }
        ]
      })

    assert run_skip == r["runSkip"]
    assert engine.execute.(%{"trigger" => "nope", "steps" => []}) == r["runUnknown"]

    assert [
             AiWorkflowEngine.safe_evaluate_condition("$.a === 1 && !$.b", %{
               "a" => 1,
               "b" => false
             }),
             AiWorkflowEngine.safe_evaluate_condition("$.constructor === Object", %{}),
             AiWorkflowEngine.safe_evaluate_condition(~s($.items[1] === "b"), %{
               "items" => ["a", "b"]
             })
           ] == r["safeEval"]
  end

  test "3. @molecule/api-ai-agents-llm matches published npm contract", %{ref: ref} do
    r = ref["aiAgentsLlm"]
    {:ok, counter} = Agent.start_link(fn -> 0 end)

    ai_fn = fn _params ->
      n = Agent.get_and_update(counter, &{&1 + 1, &1 + 1})

      if n == 1 do
        [
          %{type: "text", content: "Checking..."},
          %{type: "tool_use", id: "tc1", name: "add", input: %{"a" => 2, "b" => 3}},
          %{type: "done", usage: %{inputTokens: 10, outputTokens: 5}}
        ]
      else
        [
          %{type: "text", content: "Answer is 5"},
          %{type: "done", usage: %{inputTokens: 15, outputTokens: 4}}
        ]
      end
    end

    res =
      AgentsLLM.run([ai: {FakeAI, ai_fn}], %{
        "task" => "add 2 and 3",
        "tools" => [
          %{
            "name" => "add",
            "execute" => fn %{"a" => a, "b" => b} -> %{"sum" => a + b} end
          }
        ]
      })

    assert res["output"] == r["agentRes"]["output"]
    assert res["usage"] == r["agentRes"]["usage"]
    assert length(res["steps"]) == length(r["agentRes"]["steps"])

    assert_raise ArgumentError, r["errNoTask"], fn -> AgentsLLM.run([], %{}) end

    assert_raise ArgumentError, r["errBoth"], fn ->
      AgentsLLM.run([], %{"task" => "x", "messages" => [%{"role" => "user", "content" => "y"}]})
    end

    Agent.stop(counter)
  end

  test "4. @molecule/api-agent-runtime-claude-code matches published npm contract", %{ref: ref} do
    r = ref["claudeCode"]
    assert ClaudeCode.name() == r["name"]
    assert ClaudeCode.runtime_allowed_hosts() == r["allowedHosts"]

    bad_url =
      ClaudeCode.run([], %{"repoUrl" => "http://evil.com/a/b", "prompt" => "hi"}, %{"env" => %{}})

    assert bad_url["exitStatus"] == r["badUrlStatus"]
    assert String.contains?(bad_url["logs"], "https GitHub repo URL") == r["badUrlHasMsg"]

    bad_tok =
      ClaudeCode.run(
        [],
        %{"repoUrl" => "https://github.com/org/repo", "prompt" => "hi"},
        %{"env" => %{"GITHUB_TOKEN" => "not-a-token"}}
      )

    assert bad_tok["exitStatus"] == r["badTokenStatus"]

    assert String.contains?(bad_tok["logs"], "GITHUB_TOKEN does not look like a GitHub token") ==
             r["badTokenHasMsg"]

    # Full happy path with mock sandbox
    {:ok, destroyed} = Agent.start_link(fn -> [] end)

    sandbox_provider = %{
      create: fn _ ->
        %{
          id: "sb-1",
          apply_network: fn _hosts -> :ok end,
          write_file: fn _path, _content -> :ok end,
          exec: fn cmd, _opts ->
            cond do
              String.contains?(cmd, "example.com") ->
                %{"exitCode" => 1, "stdout" => "", "stderr" => ""}

              String.contains?(cmd, "claude -p") ->
                %{
                  "exitCode" => 0,
                  "stdout" =>
                    Jason.encode!(%{
                      "is_error" => false,
                      "usage" => %{"input_tokens" => 12, "output_tokens" => 6}
                    }),
                  "stderr" => ""
                }

              String.contains?(cmd, "git diff --cached") ->
                %{"exitCode" => 0, "stdout" => "diff --git a/x b/x\n+hi\n", "stderr" => ""}

              true ->
                %{"exitCode" => 0, "stdout" => "", "stderr" => ""}
            end
          end
        }
      end,
      destroy: fn id -> Agent.update(destroyed, &[id | &1]) end
    }

    ok_res =
      ClaudeCode.run(
        [sandbox_provider: sandbox_provider],
        %{"repoUrl" => "https://github.com/org/repo", "prompt" => "fix it"},
        %{"env" => %{"ANTHROPIC_API_KEY" => "sk-ant-1234567890"}}
      )

    assert ok_res["exitStatus"] == "completed"
    assert ok_res["patch"] == "diff --git a/x b/x\n+hi\n"
    assert ok_res["usage"]["inputTokens"] == 12
    assert Agent.get(destroyed, & &1) == ["sb-1"]
    Agent.stop(destroyed)
  end

  test "5. @molecule/api-agent-runtime-pi matches published npm contract", %{ref: ref} do
    r = ref["piRuntime"]
    assert Pi.name() == r["name"]
    assert Pi.runtime_allowed_hosts() == r["allowedHosts"]
    assert Pi.resolve_pi_model("gpt-6.2-sol") == r["resolved"]

    assert_raise RuntimeError, r["badModelErr"], fn -> Pi.resolve_pi_model("unknown-bare") end

    jsonl =
      Enum.join(
        [
          Jason.encode!(%{"type" => "session", "id" => "s1"}),
          Jason.encode!(%{
            "type" => "message_end",
            "message" => %{
              "role" => "assistant",
              "provider" => "openai",
              "model" => "gpt-6.2-sol",
              "stopReason" => "stop",
              "usage" => %{"input" => 100, "output" => 25, "cacheRead" => 10, "cacheWrite" => 5},
              "content" => [%{"type" => "text", "text" => "Done!"}]
            }
          }),
          Jason.encode!(%{"type" => "agent_settled"})
        ],
        "\n"
      )

    records = Pi.split_jsonl_records(jsonl)
    assert length(records) == r["recordCount"]
    summary = Pi.summarize_pi_events(records)
    assert summary["sawSessionHeader"] == r["summary"]["sawSessionHeader"]
    assert summary["settled"] == r["summary"]["settled"]
    assert summary["usage"]["inputTokens"] == 100
    assert summary["usage"]["outputTokens"] == 25
    assert summary["text"] == "Done!"
    assert summary["answeredBy"] == ["openai/gpt-6.2-sol"]
  end

  test "6. @molecule/api-ai-image-generation-minimax matches published npm contract", %{ref: ref} do
    r = ref["imgMinimax"]

    plug =
      json_plug(200, %{
        "data" => [
          %{"error" => %{"code" => "nsfw", "message" => "blocked"}},
          %{"url" => "https://cdn.example/img.png", "revised_prompt" => "a cat!"}
        ]
      })

    opts = [api_key: "mm-key", base_url: "http://mm.local", plug: plug]

    gen =
      Molecule.AiImageGeneration.Minimax.generate(opts, %{
        "prompt" => "a cat",
        "n" => 2,
        "size" => "1024x1024"
      })

    assert gen == r["gen"]

    assert_raise Molecule.AiImageGeneration.Minimax.Error, r["badMask"], fn ->
      Molecule.AiImageGeneration.Minimax.edit(opts, %{
        "prompt" => "edit",
        "image" => "https://x/a.png",
        "mask" => "x"
      })
    end

    assert_raise Molecule.AiImageGeneration.Minimax.Error, r["badModel"], fn ->
      Molecule.AiImageGeneration.Minimax.generate(opts, %{"prompt" => "x", "model" => "bad-model"})
    end
  end

  test "7. @molecule/api-ai-image-generation-openai matches published npm contract", %{ref: ref} do
    r = ref["imgOpenai"]
    plug = json_plug(200, %{"data" => [%{"b64_json" => "AAAA", "revised_prompt" => "rev"}]})
    opts = [api_key: "oa-key", base_url: "http://oa.local", plug: plug]

    gen =
      OpenAI.generate(opts, %{"prompt" => "sunrise", "size" => "1600x900", "quality" => "high"})

    assert gen == r["gen"]
    assert_received {:http_req, "POST", "/v1/images/generations", _, _, raw}
    assert Jason.decode!(raw) == r["capturedBody"]
  end

  test "8. @molecule/api-ai-image-generation-stability matches published npm contract", %{
    ref: ref
  } do
    r = ref["imgStability"]
    b64 = Base.encode64("pngbytes")
    plug = json_plug(200, %{"image" => b64, "seed" => 42})
    opts = [api_key: "st-key", base_url: "http://st.local", plug: plug]

    gen =
      Stability.generate_image(opts, %{
        "prompt" => "mountain",
        "model" => "core",
        "width" => 1920,
        "height" => 1080
      })

    assert gen["model"] == r["genModel"]
    assert hd(gen["images"])["seed"] == r["genSeed"]
    assert hd(gen["images"])["mimeType"] == r["genMime"]
    assert_received {:http_req, "POST", "/v2beta/stable-image/generate/core", _, _, _}

    up = Stability.upscale(opts, %{"image" => <<0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0>>})
    assert up["model"] == r["upModel"]
    assert_received {:http_req, "POST", path, _, _, _}
    assert path == r["capturedPath"]
  end

  test "9. @molecule/api-ai-image-generation-vllm-omni matches published npm contract", %{
    ref: ref
  } do
    r = ref["imgVllm"]
    plug = json_plug(200, %{"data" => [%{"b64_json" => "BBBB"}]})
    opts = [base_url: "http://vllm.local", plug: plug]
    gen = VllmOmni.generate(opts, %{"prompt" => "logo", "size" => "1920x1080"})
    assert gen == r["gen"]
    assert_received {:http_req, "POST", "/v1/images/generations", _, _, raw}
    assert Jason.decode!(raw) == r["capturedBody"]

    assert VllmOmni.nearest_qwen_image_2_1_size("1920x1080") == r["nearestQwen"]
    assert VllmOmni.nearest_minimax_h3_image_size("1920x1080") == r["nearestH3"]
    assert VllmOmni.transparent_prompt("red star.") == r["transparent"]

    assert_raise RuntimeError, r["h3StepsErr"], fn ->
      VllmOmni.generate_image(opts, %{
        "prompt" => "x",
        "model" => VllmOmni.minimax_model(),
        "steps" => 20
      })
    end
  end

  test "10. @molecule/api-ai-video-generation-kandinsky matches published npm contract", %{
    ref: ref
  } do
    r = ref["vidKandinsky"]

    plug = fn conn ->
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/json")

      case {conn.method, conn.request_path} do
        {"POST", "/v1/videos"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{"id" => "job-1", "created_at" => 1_700_000_000})
          )

        {"GET", "/v1/videos/job-1"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "id" => "job-1",
              "status" => "completed",
              "media_type" => "video/mp4",
              "duration_s" => 5
            })
          )
      end
    end

    opts = [base_url: "http://kand.local", plug: plug]
    job = Kandinsky.generate(opts, %{"prompt" => "ocean waves", "durationSeconds" => 5})
    assert job["id"] == r["job"]["id"]
    assert job["model"] == r["job"]["model"]

    st = Kandinsky.get_status(opts, job["id"])
    assert st["status"] == r["st"]["status"]
    assert st["result"]["mimeType"] == r["st"]["result"]["mimeType"]
    assert st["result"]["durationSeconds"] == r["st"]["result"]["durationSeconds"]
    assert Kandinsky.kandinsky_dimension(850) == r["dim"]
    assert Kandinsky.frames_for_duration(5, 24) == r["frames"]

    assert_raise Kandinsky.Error, r["badGuidance"], fn ->
      Kandinsky.generate(opts, %{"prompt" => "x", "guidanceScale" => 5})
    end
  end

  test "11. @molecule/api-ai-video-generation-ltx matches published npm contract", %{ref: ref} do
    r = ref["vidLtx"]

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      if conn.method == "POST", do: send(self(), {:ltx_body, Jason.decode!(raw)})
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/json")

      case {conn.method, conn.request_path} do
        {"POST", "/v2/text-to-video"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{"id" => "abc123", "created_at" => "2026-01-01T00:00:00Z"})
          )

        {"GET", "/v2/text-to-video/abc123"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "status" => "completed",
              "result" => %{"video_url" => "https://cdn.ltx/v.mp4"}
            })
          )
      end
    end

    opts = [api_key: "ltx-key", base_url: "http://ltx.local", plug: plug]
    job = Ltx.generate(opts, %{"prompt" => "forest rain"})
    assert job == r["job"]
    assert_received {:ltx_body, body}
    assert body == r["capturedBody"]
    assert Ltx.get_status(opts, job["id"]) == r["st"]

    assert_raise Ltx.Error, r["durReqErr"], fn ->
      Ltx.generate(opts, %{"prompt" => "x", "model" => "ltx-2-3-fast"})
    end
  end

  test "12. @molecule/api-ai-video-generation-minimax matches published npm contract", %{ref: ref} do
    r = ref["vidMinimax"]

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      if conn.method == "POST", do: send(self(), {:mm_body, Jason.decode!(raw)})
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/json")

      case {conn.method, conn.request_path} do
        {"POST", "/v2/video_generation"} ->
          Plug.Conn.send_resp(conn, 200, Jason.encode!(%{"task_id" => "task-99"}))

        {"GET", "/v2/query/video_generation/task-99"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "task" => %{
                "id" => "task-99",
                "status" => "succeeded",
                "created_at" => 1_700_000_000,
                "updated_at" => 1_700_000_010,
                "duration" => 5,
                "content" => %{"url" => "https://cdn.mm/v.mp4"}
              }
            })
          )
      end
    end

    opts = [api_key: "mm-key", base_url: "http://mmv.local", plug: plug]

    job =
      Molecule.AiVideoGeneration.Minimax.generate(opts, %{
        "prompt" => "drone shot",
        "resolution" => "1920x1080"
      })

    assert job == r["job"]
    assert_received {:mm_body, body}
    assert body == r["capturedBody"]

    st = Molecule.AiVideoGeneration.Minimax.get_status(opts, job["id"])
    assert st["status"] == r["st"]["status"]
    assert st["result"] == r["st"]["result"]

    assert_raise Molecule.AiVideoGeneration.Minimax.Error, fn ->
      Molecule.AiVideoGeneration.Minimax.generate(opts, %{
        "prompt" => "x",
        "resolution" => "640x480"
      })
    end
  end

  test "13. @molecule/api-ai-speech-audio8 matches published npm contract", %{ref: ref} do
    r = ref["speechAudio8"]
    wav = make_wav([0, 1000, -1000, 500], 16_000)
    {:ok, sent} = Agent.start_link(fn -> [] end)

    factory = fn _url, _headers ->
      %{
        send_text: fn msg -> Agent.update(sent, &(&1 ++ [Jason.decode!(msg)])) end,
        recv_all: fn _ms ->
          [
            {:text, Jason.encode!(%{"type" => "transcription.delta", "delta" => "hel"})},
            {:text, Jason.encode!(%{"type" => "transcription.done", "text" => "hello"})}
          ]
        end,
        close: fn _code -> :ok end
      }
    end

    tr = Audio8.transcribe([socket_factory: factory], %{"audio" => wav, "language" => "en-US"})
    assert tr == r["tr"]
    assert hd(Agent.get(sent, & &1))["type"] == r["firstMsgType"]
    Agent.stop(sent)

    assert_raise RuntimeError, r["badLang"], fn -> Audio8.to_audio8_language("fr", "en") end
    assert_raise RuntimeError, r["badDelay"], fn -> Audio8.assert_target_delay(300) end
  end

  test "14. @molecule/api-ai-speech-confucius4 matches published npm contract", %{ref: ref} do
    r = ref["speechConfucius4"]
    wav = make_wav([0, 1000, -1000, 500], 16_000)

    factory = fn _url, _headers ->
      %{
        send_text: fn _ -> :ok end,
        send_binary: fn _ -> :ok end,
        recv_all: fn _ms ->
          [
            {:text, Jason.encode!(%{"msg" => %{"text" => "ni hao"}})},
            {:text, Jason.encode!(%{"msg" => %{"reset" => true}})},
            {:close, 1000, ""}
          ]
        end,
        close: fn _ -> :ok end
      }
    end

    tr =
      Confucius4.transcribe([secret_key: "sec-key", socket_factory: factory], %{"audio" => wav})

    assert tr == r["tr"]

    assert_raise RuntimeError, r["badKeyErr"], fn ->
      Confucius4.transcribe([secret_key: "", socket_factory: factory], %{"audio" => wav})
    end
  end

  test "15. @molecule/api-ai-speech-llm matches published npm contract", %{ref: ref} do
    r = ref["speechLlm"]

    ai_fn = fn _ ->
      [%{type: "text", content: "speaker_0: Hello there\nspeaker_1: Hi!"}, %{type: "done"}]
    end

    tr =
      LLM.transcribe([ai: {FakeAI, ai_fn}], %{
        "audio" => "abc",
        "filename" => "clip.mp3",
        "diarize" => true,
        "language" => "en"
      })

    assert tr == r["tr"]
    assert LLM.audio_media_type("voice.m4a") == r["mediaType"]
    assert LLM.system_prompt(%{diarize: true, max_speakers: 2}) == r["sysPrompt"]

    assert_raise RuntimeError, r["badFmt"], fn ->
      LLM.transcribe([ai: {FakeAI, ai_fn}], %{"audio" => "abc", "responseFormat" => "srt"})
    end
  end

  test "16. @molecule/api-ai-speech-nemo-speech matches published npm contract", %{ref: ref} do
    r = ref["speechNemo"]
    wav = make_wav([0, 1000, -1000, 500], 16_000)

    plug = fn conn ->
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/json")

      case conn.request_path do
        "/v1/audio/transcriptions" ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "text" => "hello world",
              "words" => [
                %{"word" => "hello", "start" => 0, "end" => 0.5, "speaker" => 0},
                %{"word" => "world", "start" => 0.5, "end" => 1.0, "speaker" => "0"}
              ]
            })
          )

        "/v1/audio/diarizations" ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "segments" => [
                %{"start" => 1.0, "end" => 2.0, "speaker" => 1},
                %{"start" => 0.0, "end" => 1.0, "speaker" => 0}
              ]
            })
          )
      end
    end

    opts = [base_url: "http://nemo.local", plug: plug]
    assert NemoSpeech.transcribe(opts, %{"audio" => wav, "diarize" => true}) == r["tr"]
    assert NemoSpeech.diarize(opts, %{"audio" => wav}) == r["dia"]
    assert NemoSpeech.speaker_label("speaker_3") == r["spLabel"]

    assert_raise RuntimeError, r["badMax"], fn ->
      NemoSpeech.diarize(opts, %{"audio" => wav, "maxSpeakers" => 12})
    end
  end

  test "17. @molecule/api-ai-speech-whistle matches published npm contract", %{ref: ref} do
    r = ref["speechWhistle"]
    wav = make_wav([0, 16_384, -16_384, 8192], 16_000)
    assert Whistle.languages() == r["languages"]
    assert Whistle.normalize_keywords(["foo ", " bar", ""]) == r["keywords"]
    decoded = Whistle.decode_wav_to_mono_16k(wav)
    assert length(decoded) == r["decodedLen"]
    assert_in_delta Enum.at(decoded, 1), r["decodedFirst"], 1.0e-5

    assert_raise Whistle.WavError, fn -> Whistle.decode_wav_to_mono_16k("not a wav") end

    assert_raise RuntimeError, r["badLang"], fn ->
      Whistle.transcribe([default_language: "ja"], %{"audio" => wav})
    end

    assert_raise RuntimeError, r["pairErr"], fn ->
      Whistle.transcribe([engine_path: "/tmp/a.js"], %{"audio" => wav})
    end

    engine = %{
      transcribe: fn _win, _lang, _kw, _ts -> %{"text" => "hello whistle"} end,
      stream_process: fn _blk, _lang -> %{"text" => "hi", "pending" => "there"} end,
      stream_stop: fn -> %{"text" => "done"} end
    }

    assert Whistle.transcribe([engine: engine], %{"audio" => wav})["text"] == "hello whistle"
    evs = Whistle.transcribe_stream([engine: engine], [<<0, 0, 1, 0>>], %{"sampleRate" => 16_000})
    assert List.last(evs) == %{"type" => "final", "text" => "hi done"}
  end

  test "18. @molecule/api-ai-embeddings-embeddinggemma matches published npm contract", %{
    ref: ref
  } do
    r = ref["embGemma"]
    assert EmbeddingGemma.apply_task_prefix("elixir beams", "search", "query") == r["queryPrefix"]

    assert EmbeddingGemma.apply_task_prefix("elixir beams", "search", "document") ==
             r["docPrefix"]

    assert EmbeddingGemma.apply_task_prefix("elixir beams", "clustering", "document") ==
             r["symPrefix"]

    assert EmbeddingGemma.apply_task_prefix("task: custom | query: x", "search", "query") ==
             r["alreadyPrefixed"]

    vec = [3.0, 4.0 | List.duplicate(0.0, 766)]
    trunc = EmbeddingGemma.truncate_embedding(vec, 128)
    assert length(trunc) == r["truncLen"]
    assert_in_delta Enum.at(trunc, 0), Enum.at(r["truncHead"], 0), 1.0e-6
    assert_in_delta Enum.at(trunc, 1), Enum.at(r["truncHead"], 1), 1.0e-6

    assert_raise RuntimeError, r["badDim"], fn ->
      EmbeddingGemma.create_provider(dimensions: 300)
    end

    assert_raise RuntimeError, r["badTask"], fn ->
      EmbeddingGemma.create_provider(task: "nope")
    end

    assert_raise RuntimeError, r["badVideo"], fn ->
      EmbeddingGemma.create_provider(modalities: ["text", "video"])
    end

    worker = %{embed_texts: fn batch -> Enum.map(batch, fn _ -> vec end) end}
    res = EmbeddingGemma.embed([dimensions: 128, worker: worker], %{"input" => ["a", "b"]})
    assert length(res["embeddings"]) == 2
    assert length(hd(res["embeddings"])) == 128
  end

  test "19. @molecule/api-ai-embeddings-local matches published npm contract", %{ref: ref} do
    r = ref["embLocal"]
    assert Local.name() == r["name"]

    cfg =
      Local.create_provider(
        model: "Xenova/bge-small-en-v1.5",
        worker: fn b -> Enum.map(b, fn _ -> [0.5, 0.5] end) end
      )

    assert Local.embed(cfg, %{"input" => []}) == r["emptyRes"]
    assert Local.embed_documents(cfg, []) == r["emptyDocs"]
    assert Local.embed_query(cfg, "hi") == [0.5, 0.5]
    assert :ok == Local.close(cfg)
    assert_raise RuntimeError, r["closedErr"], fn -> Local.embed(cfg, %{"input" => "hi"}) end
  end

  test "20. @molecule/api-ai-translation-amazon matches published npm contract", %{ref: ref} do
    r = ref["trAmazon"]
    m = Amazon.mask_text("Hello {{0}} and Molecule!", ["Molecule"])
    assert m.masked == r["masked"]["masked"]
    assert m.originals == r["masked"]["originals"]
    assert m.offset == r["masked"]["offset"]
    assert Amazon.unmask_text(m.masked, m.originals, m.offset) == r["unmasked"]

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      target = List.first(Plug.Conn.get_req_header(conn, "x-amz-target")) || ""
      body = Jason.decode!(raw)
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/x-amz-json-1.1")

      if String.ends_with?(target, "TranslateText") do
        Plug.Conn.send_resp(
          conn,
          200,
          Jason.encode!(%{
            "TranslatedText" => "Hallo " <> body["Text"],
            "SourceLanguageCode" => "en",
            "TargetLanguageCode" => body["TargetLanguageCode"]
          })
        )
      else
        Plug.Conn.send_resp(
          conn,
          200,
          Jason.encode!(%{"Languages" => [%{"LanguageCode" => "de", "LanguageName" => "German"}]})
        )
      end
    end

    {:ok, pid} =
      Amazon.start_link(
        access_key_id: "test-access-key-00000",
        secret_access_key: "test-secret-key-00000",
        region: "us-east-1",
        endpoint: "http://aws.local/",
        plug: plug
      )

    assert Amazon.translate(pid, %{
             "text" => "World",
             "targetLang" => "de",
             "protect" => ["World"]
           }) == r["tr"]

    assert Amazon.get_supported_languages(pid) == r["langs"]
    usage = Amazon.get_usage(pid)
    assert usage["characterCount"] == r["usage"]["characterCount"]
    assert usage["characterLimit"] == :infinity

    assert_raise RuntimeError, r["emptyErr"], fn ->
      Amazon.translate(pid, %{"text" => "", "targetLang" => "de"})
    end

    Agent.stop(pid)
  end

  test "21. @molecule/api-ai-translation-bergamot matches published npm contract", %{ref: ref} do
    r = ref["trBergamot"]

    assert [
             Bergamot.to_bergamot_language("zh-CN"),
             Bergamot.to_bergamot_language("zh-TW"),
             Bergamot.to_bergamot_language("no"),
             Bergamot.to_bergamot_language("en-US")
           ] == r["langs"]

    assert [
             Bergamot.matches_server?("env.channel == 'release'"),
             Bergamot.matches_server?("env.channel == 'nightly'")
           ] == r["matches"]

    recs = [
      %{
        "fromLang" => "en",
        "toLang" => "de",
        "version" => "1.0",
        "fileType" => "model",
        "filter_expression" => "env.channel == 'release'"
      },
      %{
        "fromLang" => "en",
        "toLang" => "de",
        "version" => "1.0",
        "fileType" => "lex",
        "filter_expression" => ""
      },
      %{
        "fromLang" => "en",
        "toLang" => "de",
        "version" => "1.0",
        "fileType" => "vocab",
        "filter_expression" => ""
      },
      %{
        "fromLang" => "en",
        "toLang" => "de",
        "version" => "1.2",
        "fileType" => "model",
        "filter_expression" => ""
      },
      %{
        "fromLang" => "en",
        "toLang" => "de",
        "version" => "1.2",
        "fileType" => "lex",
        "filter_expression" => ""
      },
      %{
        "fromLang" => "en",
        "toLang" => "de",
        "version" => "1.2",
        "fileType" => "vocab",
        "filter_expression" => ""
      }
    ]

    assert Bergamot.select_model_set(recs, "en", "de")["version"] == r["selectedVersion"]
    {masked, origs} = Bergamot.mask_tokens("Hi Molecule!", ["Molecule"])
    assert masked == r["masked"]["masked"]
    assert origs == r["masked"]["originals"]
    assert Bergamot.unmask_tokens(masked, origs) == r["unmasked"]
    assert Bergamot.tokens_intact?(masked, length(origs)) == r["intact"]

    {:ok, pid} =
      Bergamot.start_link(
        records: recs,
        engine: %{translate: fn "en", "de", txt, _html -> "DE:" <> txt end}
      )

    res =
      Bergamot.translate(pid, %{
        "text" => "Hi Molecule!",
        "sourceLang" => "en",
        "targetLang" => "de",
        "protect" => ["Molecule"]
      })

    assert res["translations"] == [%{"text" => "DE:Hi Molecule!", "detectedSourceLang" => "en"}]
    Agent.stop(pid)
  end

  test "22. @molecule/api-ai-translation-madlad matches published npm contract", %{ref: ref} do
    r = ref["trMadlad"]

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/json")

      case conn.request_path do
        "/languages" ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{"languages" => ["en", "de", "zh", "zh_Hant", "no"]})
          )

        "/translate" ->
          body = Jason.decode!(raw)

          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{"translations" => Enum.map(body["texts"], &("TR:" <> &1))})
          )
      end
    end

    {:ok, pid} = Madlad.start_link(base_url: "http://madlad.local", plug: plug)

    assert Madlad.translate(pid, %{
             "text" => "Hello Molecule",
             "targetLang" => "de",
             "protect" => ["Molecule"]
           }) == r["tr"]

    assert Madlad.get_supported_languages(pid) == Enum.sort_by(r["langs"], & &1["language"])

    assert [
             Madlad.to_madlad_language("zh-CN"),
             Madlad.to_madlad_language("zh-TW"),
             Madlad.to_madlad_language("nb")
           ] == r["normLangs"]

    assert_raise Madlad.UnsupportedLanguageError, r["badLang"], fn ->
      Madlad.translate(pid, %{"text" => "hi", "targetLang" => "zz"})
    end

    Agent.stop(pid)
  end

  test "23. @molecule/api-ai-vector-store-pinecone matches published npm contract", %{ref: ref} do
    r = ref["vecPinecone"]
    assert Pinecone.name() == r["name"]
    assert is_binary(r["missingKeyErr"])

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      conn = Plug.Conn.put_resp_header(conn, "content-type", "application/json")

      case {conn.method, conn.request_path} do
        {"POST", "/indexes"} ->
          Plug.Conn.send_resp(conn, 201, "{}")

        {"GET", "/indexes/mol-docs"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "host" => "http://pc-data.local",
              "metric" => "euclidean",
              "status" => %{"ready" => true, "state" => "Ready"}
            })
          )

        {"GET", "/indexes"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{"indexes" => [%{"name" => "mol-docs"}, %{"name" => "other"}]})
          )

        {"POST", "/vectors/upsert"} ->
          send(self(), {:pc_upsert, Jason.decode!(raw)})
          Plug.Conn.send_resp(conn, 200, "{}")

        {"POST", "/query"} ->
          send(self(), {:pc_query, Jason.decode!(raw)})

          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "matches" => [
                %{
                  "id" => "v1",
                  "score" => 1.0,
                  "values" => [1.0, 0.0],
                  "metadata" => %{"_content" => "hello", "tag" => "a"}
                }
              ]
            })
          )

        {"GET", "/vectors/fetch"} ->
          Plug.Conn.send_resp(
            conn,
            200,
            Jason.encode!(%{
              "vectors" => %{
                "v1" => %{
                  "id" => "v1",
                  "values" => [1.0, 0.0],
                  "metadata" => %{"_content" => "hello"}
                }
              }
            })
          )

        {"POST", "/vectors/delete"} ->
          Plug.Conn.send_resp(conn, 200, "{}")

        {"DELETE", "/indexes/mol-docs"} ->
          Plug.Conn.send_resp(conn, 202, "{}")
      end
    end

    {:ok, pid} =
      Pinecone.start_link(api_key: "pc-key", base_url: "http://pc-ctrl.local", plug: plug)

    assert :ok ==
             Pinecone.create_collection(pid, %{
               "name" => "docs",
               "dimension" => 2,
               "metric" => "euclidean"
             })

    assert Pinecone.list_collections(pid) == ["docs"]

    assert :ok ==
             Pinecone.upsert(pid, %{
               "collection" => "docs",
               "records" => [
                 %{
                   "id" => "v1",
                   "embedding" => [1.0, 0.0],
                   "content" => "hello",
                   "metadata" => %{"tag" => "a"}
                 }
               ]
             })

    assert_received {:pc_upsert,
                     %{
                       "vectors" => [
                         %{"id" => "v1", "metadata" => %{"_content" => "hello", "tag" => "a"}}
                       ]
                     }}

    hits =
      Pinecone.query(pid, %{
        "collection" => "docs",
        "embedding" => [1.0, 0.0],
        "filter" => [%{"field" => "tag", "operator" => "eq", "value" => "a"}]
      })

    assert_received {:pc_query, %{"filter" => %{"tag" => %{"$eq" => "a"}}}}
    assert hd(hits)["score"] == 0.5
    assert hd(hits)["record"]["content"] == "hello"
    assert hd(hits)["record"]["metadata"] == %{"tag" => "a"}

    fetched = Pinecone.fetch(pid, %{"collection" => "docs", "ids" => ["v1"]})
    assert hd(fetched)["content"] == "hello"
    assert not Map.has_key?(hd(fetched), "metadata")
    assert :ok == Pinecone.delete(pid, %{"collection" => "docs", "ids" => ["v1"]})
    assert :ok == Pinecone.delete_collection(pid, "docs")
    Agent.stop(pid)
  end

  test "24. @molecule/api-ocr-teleocr matches published npm contract", %{ref: ref} do
    r = ref["ocrTeleocr"]
    assert TeleOcr.prompts() == r["prompts"]

    ai_fn = fn _ ->
      [
        %{type: "text", content: "Hello OCR"},
        %{type: "done", usage: %{inputTokens: 5, outputTokens: 10}}
      ]
    end

    assert TeleOcr.recognize([ai: {FakeAI, ai_fn}], %{"data" => "img", "mimeType" => "image/png"}) ==
             r["rec"]

    assert TeleOcr.convert_otsl_to_html("<fcel>A<lcel><nl><fcel>B<fcel>C") == r["otslHtml"]
    assert TeleOcr.format_formula("\\[ x^2 + y^2 \\]") == r["formula"]
  end

  test "25. @molecule/api-ocr-tesseract matches published npm contract", %{ref: ref} do
    r = ref["ocrTesseract"]
    assert Tesseract.name() == r["name"]

    assert_raise RuntimeError, r["badLang"], fn ->
      Tesseract.recognize([], %{"data" => "x", "mimeType" => "image/png"}, %{
        "language" => "../etc/passwd"
      })
    end

    res =
      Tesseract.recognize(
        [runner: fn _in, "eng" -> %{"text" => "hello", "confidence" => 95.0} end],
        %{"data" => "x", "mimeType" => "image/png"}
      )

    assert res == %{
             "text" => "hello",
             "pages" => [%{"pageNumber" => 1, "text" => "hello", "confidence" => 0.95}]
           }

    assert :ok == Tesseract.dispose([])
  end

  test "26. @molecule/api-ocr-textract matches published npm contract", %{ref: ref} do
    r = ref["ocrTextract"]

    plug =
      json_plug(200, %{
        "Blocks" => [
          %{"BlockType" => "PAGE"},
          %{"BlockType" => "LINE", "Text" => "First line", "Confidence" => 98.0},
          %{"BlockType" => "LINE", "Text" => "Second line", "Confidence" => 92.0},
          %{"BlockType" => "WORD", "Text" => "First", "Confidence" => 99.0}
        ]
      })

    opts = [
      access_key_id: "test-access-key-00000",
      secret_access_key: "test-secret-key-00000",
      region: "us-east-1",
      endpoint: "http://textract.local/",
      plug: plug
    ]

    assert Textract.recognize(opts, %{"data" => "png", "mimeType" => "image/png"}) == r["rec"]

    assert_raise RuntimeError, r["badMime"], fn ->
      Textract.recognize(opts, %{"data" => "pdf", "mimeType" => "application/pdf"})
    end

    assert_raise RuntimeError, r["tooBig"], fn ->
      Textract.recognize(opts, %{
        "data" => :binary.copy(<<0>>, 5 * 1024 * 1024 + 1),
        "mimeType" => "image/png"
      })
    end
  end
end
