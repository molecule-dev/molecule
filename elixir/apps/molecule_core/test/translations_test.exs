defmodule Molecule.TranslationTest do
  use ExUnit.Case
  alias Molecule.AiTranslation.Remote

  setup_all do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/translations.mjs", __DIR__)],
        env: [{"DEEPL_BASE_URL", nil}, {"GOOGLE_TRANSLATE_BASE_URL", nil}]
      )

    %{ref: Jason.decode!(raw)}
  end

  for kind <- [:google, :deepl] do
    @kind kind
    test "published #{kind} translation, batching, protected terms, language discovery, usage and retries",
         %{ref: ref} do
      rows = ref[to_string(@kind)]
      assert length(rows) == 14
      google = @kind == :google

      url =
        if google, do: "https://translation.googleapis.com", else: "https://api-free.deepl.com"

      opts = [
        kind: @kind,
        api_key: "fixture:fx",
        base_url: url,
        plug: {Req.Test, __MODULE__},
        sleep: fn ms -> send(self(), {:delay, ms}) end
      ]

      pid = start_supervised!({Remote, opts})

      for row <- rows do
        for call <- row["calls"] do
          Req.Test.expect(__MODULE__, fn conn ->
            assert Plug.Conn.request_url(conn) == call["url"]
            assert conn.method == call["method"]

            assert Plug.Conn.get_req_header(
                     conn,
                     if(google, do: "x-goog-api-key", else: "authorization")
                   ) == [call["auth"]]

            {:ok, raw, conn} = Plug.Conn.read_body(conn)
            body = if raw != "", do: Jason.decode!(raw)
            assert body == call["body"]
            respond(conn, google, call["status"], row["op"], body)
          end)
        end

        actual =
          try do
            case row["op"] do
              "translate" ->
                Remote.translate(pid, row["params"])

              "getUsage" ->
                Map.update!(Remote.get_usage(pid), "characterLimit", fn x ->
                  if x == :infinity, do: nil, else: x
                end)

              "getSupportedLanguages" ->
                Remote.get_supported_languages(pid, row["type"])
            end
          rescue
            e in Molecule.Hosted.Error -> %{"status" => e.status, "message" => e.message}
          end

        assert actual == row["response"]
        for ms <- row["delays"], do: assert_received({:delay, ^ms})
        refute_received {:delay, _}
        Req.Test.verify!(__MODULE__)
      end
    end

    @tag :vendor
    test "live #{kind} lists target languages without submitting translation data" do
      pid = start_supervised!({Remote, [kind: @kind]})
      languages = Remote.get_supported_languages(pid, "target")
      assert Enum.any?(languages, &(String.downcase(&1["language"]) == "fr"))
    end
  end

  defp respond(conn, google, status, _, _) when status != 200 do
    body = if google, do: %{error: %{message: "rateLimitExceeded"}}, else: %{message: "quota"}

    conn
    |> Plug.Conn.put_resp_header("retry-after", "90")
    |> Plug.Conn.send_resp(status, if(status == 400, do: "bad type", else: Jason.encode!(body)))
  end

  defp respond(conn, _, _, "getUsage", _),
    do: Req.Test.json(conn, %{character_count: 235, character_limit: 500})

  defp respond(conn, true, _, "getSupportedLanguages", _),
    do:
      Req.Test.json(conn, %{
        data: %{languages: [%{language: "en", name: "English"}, %{language: "fr"}]}
      })

  defp respond(conn, false, _, "getSupportedLanguages", _),
    do:
      Req.Test.json(conn, [
        %{language: "EN", name: "English", supports_formality: false},
        %{language: "FR", name: "French"}
      ])

  defp respond(conn, google, _, _, body) do
    rows =
      for {text, i} <- Enum.with_index(body["text"] || body["q"]) do
        text = "&#x41;&#39;" <> text

        if google,
          do: %{translatedText: text, detectedSourceLanguage: if(i > 0, do: "EN")},
          else: %{text: text, detected_source_language: "EN"}
      end

    Req.Test.json(
      conn,
      if(google, do: %{data: %{translations: rows}}, else: %{translations: rows})
    )
  end
end
