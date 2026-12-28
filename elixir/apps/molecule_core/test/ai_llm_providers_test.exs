defmodule Molecule.AiLlmProvidersTest do
  use ExUnit.Case
  alias Molecule.AI

  alias Molecule.AI.{
    Alibaba,
    Anthropic,
    DeepSeek,
    Google,
    Local,
    MiniMax,
    Moonshot,
    OpenAI,
    XAI,
    Zhipu
  }

  defp sse_plug(lines, extra_headers \\ []) do
    body = Enum.join(lines, "\n") <> "\n"

    fn conn ->
      {:ok, req_body, conn} = Plug.Conn.read_body(conn)

      send(
        self(),
        {:req, conn.request_path, conn.query_string, conn.req_headers, Jason.decode!(req_body)}
      )

      conn =
        Enum.reduce(
          [{"content-type", "text/event-stream"}, {"x-request-id", "trace-1"} | extra_headers],
          conn,
          fn {k, v}, c -> Plug.Conn.put_resp_header(c, k, v) end
        )

      Plug.Conn.send_resp(conn, 200, body)
    end
  end

  defp normalize(events) do
    Enum.map(events, fn
      %{type: "done", provider: prov} = ev ->
        has_req = is_binary(prov[:requestId]) and prov[:requestId] != ""
        %{ev | provider: prov |> Map.delete(:requestId) |> Map.put(:hasRequestId, has_req)}

      ev ->
        ev
    end)
    |> Jason.encode!()
    |> Jason.decode!()
  end

  setup_all do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/ai-llm-providers.mjs", __DIR__)])

    %{ref: Jason.decode!(raw)}
  end

  test "published Anthropic SSE streaming, tool ID sanitization, thinking and usage match npm", %{
    ref: ref
  } do
    assert Anthropic.to_anthropic_tool_id("call_abc-123") == "call_abc-123"

    assert Anthropic.to_anthropic_tool_id("call.with:bad/chars") ==
             ref["anthropic"]["sanitizedId"]

    plug =
      sse_plug([
        "event: message_start",
        ~s(data: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":10,"cache_creation_input_tokens":4,"cache_read_input_tokens":6}}}),
        "",
        "event: content_block_start",
        ~s(data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
        "",
        "event: content_block_delta",
        ~s(data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}),
        "",
        "event: content_block_start",
        ~s(data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}),
        "",
        "event: content_block_delta",
        ~s(data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hello"}}),
        "",
        "event: content_block_start",
        ~s(data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"lookup","input":{}}}),
        "",
        "event: content_block_delta",
        ~s(data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"x\\"}"}}),
        "",
        "event: content_block_stop",
        ~s(data: {"type":"content_block_stop","index":2}),
        "",
        "event: message_delta",
        ~s(data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}),
        ""
      ])

    events =
      Anthropic.chat(
        [api_key: "k", base_url: "http://local.test", plug: plug],
        %{
          messages: [%{role: "user", content: "hi"}],
          system: "sys",
          thinking: %{type: "enabled", budgetTokens: 2048},
          tools: [
            %{name: "lookup", description: "desc", parameters: %{type: "object", properties: %{}}}
          ],
          requestId: "req-anth-1"
        }
      )
      |> Enum.to_list()

    assert_received {:req, "/v1/messages", _, headers, body}
    # No model is passed, so this is the port's default: the current Opus, the
    # same id the TypeScript bond defaults to (opus-5-5 → opus-5-6 on 2026-12-21).
    assert body["model"] == "claude-opus-5-6"
    assert {"anthropic-beta", "interleaved-thinking-2025-05-14"} in headers
    assert body["thinking"] == %{"type" => "enabled", "budget_tokens" => 2048}
    assert body["system"] == "sys"
    refute Map.has_key?(body, "temperature")

    norm = normalize(events)

    assert Enum.filter(norm, &(&1["type"] == "thinking")) == [
             %{"type" => "thinking", "content" => "plan"}
           ]

    assert Enum.filter(norm, &(&1["type"] == "text")) == [
             %{"type" => "text", "content" => "hello"}
           ]

    assert Enum.filter(norm, &(&1["type"] == "tool_use")) == [
             %{"type" => "tool_use", "id" => "t1", "name" => "lookup", "input" => %{"q" => "x"}}
           ]

    done = List.last(norm)
    ref_done = List.last(ref["anthropic"]["events"])
    assert done["usage"] == ref_done["usage"]
  end

  test "published OpenAI Responses API SSE, developer system input, replay signatures and usage match npm",
       %{ref: ref} do
    plug =
      sse_plug([
        "event: response.created",
        ~s(data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-6-luna"}}),
        "",
        "event: response.output_item.added",
        ~s(data: {"type":"response.output_item.added","item":{"type":"web_search_call","id":"ws_1"}}),
        "",
        "event: response.output_item.done",
        ~s(data: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc"}}),
        "",
        "event: response.output_item.added",
        ~s(data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"calc"}}),
        "",
        "event: response.function_call_arguments.delta",
        ~s(data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"n\\":2}"}),
        "",
        "event: response.output_item.done",
        ~s(data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"calc","arguments":"{\\"n\\":2}"}}),
        "",
        "event: response.output_text.delta",
        ~s(data: {"type":"response.output_text.delta","delta":"done"}),
        "",
        "event: response.completed",
        ~s(data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-6-luna","usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":5},"output_tokens":12,"output_tokens_details":{"reasoning_tokens":4}}}}),
        ""
      ])

    events =
      OpenAI.chat(
        [api_key: "k", base_url: "http://local.test", api: :responses, plug: plug],
        %{
          system: "dev-prompt",
          messages: [%{role: "user", content: "hi"}],
          tools: [
            %{name: "calc", description: "math", parameters: %{type: "object", properties: %{}}}
          ],
          requestId: "req-oai-1"
        }
      )
      |> Enum.to_list()

    assert_received {:req, "/v1/responses", _, _, body}
    assert hd(body["input"]) == %{"role" => "developer", "content" => "dev-prompt"}
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["store"] == false

    norm = normalize(events)
    tool_use = Enum.find(norm, &(&1["type"] == "tool_use"))
    assert tool_use["name"] == "calc"
    assert tool_use["input"] == %{"n" => 2}
    assert String.starts_with?(tool_use["signature"], "openai-responses-items:v1:")
    assert List.last(norm)["usage"] == List.last(ref["openaiResponses"]["events"])["usage"]
  end

  test "published Google Gemini SSE streaming, multimodal, thinking, thoughtSignature and grounding match npm",
       %{ref: ref} do
    plug =
      sse_plug([
        ~s(data:{"responseId":"g_1","modelVersion":"gemini-4-hydrogen","candidates":[{"content":{"parts":[{"text":"hmm","thought":true},{"text":"ans"},{"functionCall":{"name":"fn","args":{"a":1}},"thoughtSignature":"AbCd1234=="}]},"groundingMetadata":{"webSearchQueries":["q1","q2"]}}],"usageMetadata":{"promptTokenCount":30,"cachedContentTokenCount":10,"candidatesTokenCount":8,"thoughtsTokenCount":5}}),
        ""
      ])

    events =
      Google.chat(
        [api_key: "gk", base_url: "http://local.test/v1beta", plug: plug],
        %{
          system: "gsys",
          messages: [
            %{
              role: "user",
              content: [
                %{type: "text", text: "go"},
                %{type: "image", mediaType: "image/png", data: "AA=="}
              ]
            }
          ],
          thinking: %{type: "enabled", budgetTokens: 1024},
          tools: [%{name: "fn", description: "d", parameters: %{type: "object", properties: %{}}}],
          serverTools: [%{type: "google_search"}],
          requestId: "req-g-1"
        }
      )
      |> Enum.to_list()

    # No model is passed, so this is the bond's default: gemini-helium, which
    # carries no version number. It is named in the thinking allow-list for that
    # reason — without it the thinkingConfig asserted below was never sent.
    assert_received {:req, "/v1beta/models/gemini-helium:streamGenerateContent", "alt=sse",
                     headers, body}

    assert {"x-goog-api-key", "gk"} in headers
    assert body["systemInstruction"] == %{"parts" => [%{"text" => "gsys"}]}
    assert body["toolConfig"]["includeServerSideToolInvocations"] == true

    assert body["generationConfig"]["thinkingConfig"] == %{
             "includeThoughts" => true,
             "thinkingBudget" => 1024
           }

    norm = normalize(events)

    assert Enum.find(norm, &(&1["type"] == "thinking")) == %{
             "type" => "thinking",
             "content" => "hmm"
           }

    assert Enum.find(norm, &(&1["type"] == "text")) == %{"type" => "text", "content" => "ans"}
    tu = Enum.find(norm, &(&1["type"] == "tool_use"))
    assert tu["signature"] == "AbCd1234=="
    assert List.last(norm)["usage"] == List.last(ref["google"]["events"])["usage"]
  end

  test "published Local AI keyless completions, stop cap, reasoning and 404 message match npm", %{
    ref: ref
  } do
    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      send(self(), {:req, conn.request_path, conn.req_headers, Jason.decode!(raw)})

      Req.Test.json(conn, %{
        "id" => "loc_1",
        "model" => "llama3.1",
        "choices" => [
          %{
            "message" => %{"content" => "local-ok", "reasoning" => "step"},
            "finish_reason" => "stop"
          }
        ],
        "usage" => %{"prompt_tokens" => 7, "completion_tokens" => 3}
      })
    end

    events =
      Local.chat(
        [base_url: "http://local.test/v1", plug: plug],
        %{
          stream: false,
          messages: [%{role: "user", content: "hi"}],
          stop: ~w(a b c d e),
          requestId: "req-loc-1"
        }
      )
      |> Enum.to_list()

    assert_received {:req, "/v1/chat/completions", headers, body}
    refute Enum.any?(headers, fn {k, _} -> k == "authorization" end)
    assert body["stop"] == ~w(a b c d)
    assert body["max_tokens"] == 4096

    norm = normalize(events)

    assert Enum.find(norm, &(&1["type"] == "thinking")) == %{
             "type" => "thinking",
             "content" => "step"
           }

    assert Enum.find(norm, &(&1["type"] == "text")) == %{
             "type" => "text",
             "content" => "local-ok"
           }

    assert List.last(norm)["usage"] == List.last(ref["local"]["events"])["usage"]

    plug404 = fn conn -> Plug.Conn.send_resp(conn, 404, "not found") end

    [err] =
      Local.chat([base_url: "http://local.test/v1", plug: plug404], %{
        stream: false,
        messages: [%{role: "user", content: "hi"}]
      })
      |> Enum.to_list()

    assert err.type == "error"
    assert err.message == hd(ref["local"]["err404"])["message"]
  end

  test "published MiniMax model-line routing, reasoning_split and unknown model guard match npm",
       %{ref: ref} do
    plug =
      sse_plug([
        ~s(data: {"id":"mm_1","model":"minimax-m4","choices":[{"delta":{"reasoning_content":"r","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":4}}),
        "",
        "data: [DONE]",
        ""
      ])

    events =
      MiniMax.chat(
        [api_key: "mk", base_url: "http://local.test", plug: plug],
        %{
          model: "minimax-m4",
          messages: [%{role: "user", content: "hi"}],
          thinking: %{type: "enabled", budgetTokens: 1024, effort: "high"},
          requestId: "req-mm-1"
        }
      )
      |> Enum.to_list()

    assert_received {:req, "/v1/chat/completions", _, _, body}
    assert body["reasoning_split"] == true
    assert body["thinking"] == %{"type" => "adaptive"}
    assert body["reasoning_effort"] == "high"
    assert List.last(normalize(events))["usage"] == List.last(ref["minimax"]["events"])["usage"]

    assert_raise ArgumentError, fn ->
      MiniMax.chat([api_key: "mk", base_url: "http://local.test", plug: plug], %{
        model: "minimax-m9",
        messages: []
      })
    end
  end

  test "published DeepSeek image token estimation, cache-miss usage and strict finish validation match npm",
       %{ref: ref} do
    estimates = [
      AI.estimate_image_input_tokens({DeepSeek, [api_key: "dk"]}, %{
        model: "deepseek-flash",
        mediaType: "image/png"
      }),
      AI.estimate_image_input_tokens({DeepSeek, [api_key: "dk"]}, %{
        model: "other",
        mediaType: "image/png"
      }),
      AI.estimate_image_input_tokens({DeepSeek, [api_key: "dk"]}, %{
        model: "deepseek-flash",
        mediaType: "image/tiff"
      })
    ]

    assert Jason.decode!(Jason.encode!(estimates)) == ref["deepseek"]["estimates"]

    plug =
      sse_plug([
        ~s(data: {"id":"ds_1","model":"deepseek-flash","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"prompt_cache_hit_tokens":12,"prompt_cache_miss_tokens":8,"completion_tokens":5}}),
        "",
        "data: [DONE]",
        ""
      ])

    events =
      DeepSeek.chat([api_key: "dk", base_url: "http://local.test", plug: plug], %{
        messages: [%{role: "user", content: "hi"}],
        requestId: "req-ds-1"
      })
      |> Enum.to_list()

    assert List.last(normalize(events))["usage"] == List.last(ref["deepseek"]["events"])["usage"]

    # Truncated length finish_reason produces error event instead of done
    plug_len =
      sse_plug([
        ~s(data: {"id":"ds_2","model":"deepseek-flash","choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}),
        "",
        "data: [DONE]",
        ""
      ])

    len_evs =
      DeepSeek.chat([api_key: "dk", base_url: "http://local.test", plug: plug_len], %{
        messages: [%{role: "user", content: "hi"}]
      })
      |> Enum.to_list()

    assert List.last(len_evs).errorKey == "ai.error.responseTokenLimit"
  end

  test "Moonshot K3 models are sent only the reasoning_effort levels they document" do
    # kimi-k3.2-flash adds medium and xhigh to the three levels of the other Kimi K3 ids, on both
    # transports. Moonshot answers an undocumented one with 200 and ignores it, so the turn would run
    # at the upstream default, max. The allow-list is read from the CATALOG id although the wire
    # carries the mapped one.
    cases = [
      {"kimi-k3.2-flash", "low", "low"},
      {"kimi-k3.2-flash", "medium", "medium"},
      {"kimi-k3.2-flash", "high", "high"},
      {"kimi-k3.2-flash", "xhigh", "xhigh"},
      {"kimi-k3.2-flash", "max", "max"},
      {"kimi-k3.1-pro", "medium", nil},
      {"kimi-k3.1-pro-highspeed", "xhigh", nil},
      {"kimi-k3", "medium", nil}
    ]

    chat_reply = %{
      "id" => "ex_chat",
      "choices" => [
        %{"message" => %{"role" => "assistant", "content" => "ok"}, "finish_reason" => "stop"}
      ],
      "usage" => %{"prompt_tokens" => 3, "completion_tokens" => 1}
    }

    search_reply = %{
      "id" => "ex_search",
      "status" => "completed",
      "output" => [],
      "usage" => %{"input_tokens" => 5, "output_tokens" => 1}
    }

    for search <- [false, true], {model, effort, sent} <- cases do
      plug = fn conn ->
        {:ok, raw, conn} = Plug.Conn.read_body(conn)
        send(self(), {:req, conn.request_path, Jason.decode!(raw)})

        Req.Test.json(
          conn,
          if(conn.request_path == "/v1/responses", do: search_reply, else: chat_reply)
        )
      end

      events =
        Moonshot.chat(
          [
            api_key: "k",
            base_url: "https://api.moonshot.ai",
            plug: plug,
            model_map: %{"kimi-k3.2-flash" => "ex-upstream"}
          ],
          %{
            messages: [%{role: "user", content: "hi"}],
            requestId: "req-ex-effort",
            model: model,
            stream: false,
            thinking: %{type: "enabled", budgetTokens: 8000, effort: effort},
            serverTools: if(search, do: [%{type: "web_search", name: "search"}], else: [])
          }
        )
        |> Enum.to_list()

      assert_received {:req, path, body}
      assert path == if(search, do: "/v1/responses", else: "/v1/chat/completions")
      assert body["model"] == if(model == "kimi-k3.2-flash", do: "ex-upstream", else: model)

      assert if(search,
               do: body["reasoning"] && body["reasoning"]["effort"],
               else: body["reasoning_effort"]
             ) ==
               sent

      refute Enum.any?(events, &(&1.type == "error"))
    end
  end

  test "published Alibaba, Moonshot, xAI and Zhipu SSE usage, retries and identity guards match npm",
       %{ref: ref} do
    for {key, mod} <- [
          {"alibaba", Alibaba},
          {"moonshot", Moonshot},
          {"xai", XAI},
          {"zhipu", Zhipu}
        ] do
      plug = fn conn ->
        {:ok, raw, conn} = Plug.Conn.read_body(conn)
        b = Jason.decode!(raw)

        sse =
          ~s(data: {"id":"id_1","model":"#{b["model"]}","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":25,"prompt_tokens_details":{"cached_tokens":5,"cache_creation_input_tokens":3},"completion_tokens":6,"completion_tokens_details":{"reasoning_tokens":2}}}\n\ndata: [DONE]\n\n)

        conn
        |> Plug.Conn.put_resp_header("content-type", "text/event-stream")
        |> Plug.Conn.send_resp(200, sse)
      end

      events =
        mod.chat([api_key: "k", base_url: "http://local.test", plug: plug], %{
          messages: [%{role: "user", content: "hi"}],
          requestId: "req-#{key}"
        })
        |> Enum.to_list()

      assert List.last(normalize(events))["usage"] == List.last(ref[key])["usage"]
    end

    # Cross-talk identity mismatch guard aborts without done
    foreign_plug =
      sse_plug([
        ~s(data: {"id":"x_1","model":"grok-4.7","user":"wrong-user","choices":[{"delta":{"content":"leak"},"finish_reason":"stop"}]}),
        "",
        "data: [DONE]",
        ""
      ])

    evs =
      XAI.chat([api_key: "k", base_url: "http://local.test", plug: foreign_plug], %{
        messages: [%{role: "user", content: "hi"}],
        endUserId: "expected-user"
      })
      |> Enum.to_list()

    assert [%{type: "error", errorKey: "ai.error.apiError"}] = evs

    # Non-retryable OpenAI quota error skips retries
    calls = :counters.new(1, [])

    quota_plug = fn conn ->
      :counters.add(calls, 1, 1)

      conn
      |> Plug.Conn.put_status(429)
      |> Req.Test.json(%{"error" => %{"code" => "insufficient_quota", "message" => "out"}})
    end

    [q_err] =
      OpenAI.chat(
        [api_key: "k", quota_semantics: :openai, retry_base_delay_ms: 0, plug: quota_plug],
        %{messages: [%{role: "user", content: "hi"}]}
      )
      |> Enum.to_list()

    assert q_err.type == "error"
    assert :counters.get(calls, 1) == 1
  end
end
