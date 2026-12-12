defmodule Molecule.HostedLanguageTest do
  use ExUnit.Case
  alias Molecule.AiTranslation.Hosted, as: Translation
  alias Molecule.Moderation.Hosted, as: Classifier

  defp reference(kind) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/hosted-language.mjs", __DIR__), kind])

    Jason.decode!(raw)
  end

  defp options(config) do
    [
      api_key: config["apiKey"] || "fixture",
      services_url: config["servicesUrl"] || "https://example.test/services/",
      plug: &plug/1
    ]
  end

  defp plug(conn) do
    row = Process.get(:expected)
    {:ok, body, conn} = Plug.Conn.read_body(conn)

    assert [
             Plug.Conn.request_url(conn),
             conn.method,
             hd(Plug.Conn.get_req_header(conn, "authorization")),
             Jason.decode!(body)
           ] == row["request"]

    send(self(), :called)

    conn
    |> Plug.Conn.put_resp_header("retry-after", "2.2")
    |> Plug.Conn.send_resp(row["status"], row["raw"])
  end

  defp compare(row, call) do
    Process.put(:expected, row)

    case row["error"] do
      nil ->
        assert call.() == row["value"]

      [nil, nil, msg, nil] ->
        assert_raise ArgumentError, msg, call

      err ->
        e = assert_raise Molecule.Hosted.Error, call
        assert [e.status, e.error_key, e.message, e.retry_after_seconds] == err
    end

    if row["request"], do: assert_received(:called), else: refute_received(:called)
  end

  test "published hosted translation languages, protected text, usage counts and errors" do
    ref = reference("translation")
    pid = start_supervised!({Translation, options(nil)})
    assert Translation.get_supported_languages(pid, "target") == ref["extra"]
    assert length(ref["rows"]) == 13

    for row <- ref["rows"] do
      target =
        if row["config"],
          do: start_supervised!({Translation, options(row["config"])}, id: make_ref()),
          else: pid

      compare(row, fn -> Translation.translate(target, row["input"]) end)

      assert %{"characterCount" => count, "characterLimit" => :infinity} =
               Translation.get_usage(pid)

      assert [count, "Infinity"] == row["usage"]
    end
  end

  test "published hosted moderation text and image classification, response validation and redaction" do
    ref = reference("moderation")
    assert Jason.decode!(Jason.encode!(Classifier.limits())) == ref["extra"]
    assert length(ref["rows"]) == 21

    for row <- ref["rows"] do
      opts = options(row["config"])

      compare(row, fn ->
        case row["op"] do
          "check" ->
            Classifier.check(opts, row["input"], row["options"])

          "checkImage" ->
            Classifier.check_image(opts, :binary.copy(<<255>>, row["input"]), row["options"])
        end
      end)
    end
  end
end
