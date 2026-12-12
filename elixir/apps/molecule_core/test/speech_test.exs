defmodule Molecule.SpeechTest do
  use ExUnit.Case
  alias Molecule.AiSpeech.{OpenAI, ElevenLabs}

  test "published OpenAI speech synthesis, transcription, translation, timestamp granularities and retries" do
    check("openai", OpenAI, 25)
  end

  test "published ElevenLabs synthesis, stream, voice catalog, settings and retry policy" do
    check("elevenlabs", ElevenLabs, 14)
  end

  @tag :vendor
  test "live ElevenLabs voice catalog returns voice IDs and names" do
    voices = ElevenLabs.list_voices(base_url: "https://api.elevenlabs.io")
    assert Enum.any?(voices, fn v -> is_binary(v["voiceId"]) and is_binary(v["name"]) end)
  end

  defp body(params) do
    Map.new(params, fn
      {k, %Plug.Upload{} = v} ->
        {k, [v.filename, v.content_type, File.read!(v.path) |> :binary.bin_to_list()]}

      pair ->
        pair
    end)
  end

  defp check(kind, mod, n) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/speech.mjs", __DIR__)])
    rows = Jason.decode!(raw) |> Enum.filter(&(&1["kind"] == kind))
    assert length(rows) == n

    for row <- rows do
      id = make_ref()
      Process.put(id, row["calls"])

      plug = fn c ->
        [next | tail] = Process.get(id)
        Process.put(id, tail)
        assert c.method == next["method"]
        assert Plug.Conn.request_url(c) == next["url"]

        for {k, v} <- next["headers"],
            do: assert(Plug.Conn.get_req_header(c, String.downcase(k)) == [v])

        assert body(c.body_params) == next["data"]

        bytes =
          if is_list(next["body"]), do: :binary.list_to_bin(next["body"]), else: next["body"]

        c
        |> Plug.Conn.put_resp_header("retry-after", "0")
        |> Plug.Conn.put_resp_header("content-type", "audio/test")
        |> Plug.Conn.send_resp(next["code"], bytes)
      end

      opts = [
        plug: plug,
        api_key: "fixture",
        base_url: "https://fixture.invalid",
        default_stt_model: row["config"]["defaultSTTModel"]
      ]

      op = Molecule.Provider.function(row["op"])

      p =
        if row["p"]["audio"],
          do: Map.update!(row["p"], "audio", &:binary.list_to_bin/1),
          else: row["p"]

      invoke = fn -> apply(mod, op, if(op == :list_voices, do: [opts], else: [opts, p])) end

      if reason = row["error"] do
        assert_raise RuntimeError, reason, invoke
      else
        result =
          case invoke.() do
            %{"audio" => _} = v -> Map.update!(v, "audio", &:binary.bin_to_list/1)
            stream when op == :synthesize_stream -> stream |> Enum.join() |> :binary.bin_to_list()
            other -> other
          end

        assert result == row["value"]
      end

      assert Process.delete(id) == []
    end
  end
end
