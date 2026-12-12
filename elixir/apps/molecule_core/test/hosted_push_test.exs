defmodule Molecule.HostedPushTest do
  use ExUnit.Case
  alias Molecule.Push.Hosted
  alias Molecule.Hosted.Error

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/hosted-push.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  defp error(%Error{} = e), do: [e.message, e.status, e.error_key, nil, nil, nil]
  defp error(%Hosted.Error{} = e), do: [e.message, nil, nil, e.status_code, e.headers, e.body]

  defp invoke(fun) do
    {:ok, fun.()}
  rescue
    e in [Hosted.Error, Error] -> {:error, error(e)}
  end

  defp start_provider(plug),
    do:
      start_supervised!(
        {Hosted, api_key: "fixture", services_url: "https://example.test/services/", plug: plug}
      )

  defp request(conn) do
    {:ok, body, conn} = Plug.Conn.read_body(conn)

    {[
       Plug.Conn.request_url(conn),
       conn.method,
       hd(Plug.Conn.get_req_header(conn, "authorization")),
       Jason.decode!(body)
     ], conn}
  end

  test "published hosted push payloads, subscription errors, expired endpoints and batch order",
       %{ref: ref} do
    assert Jason.decode!(Jason.encode!(Hosted.limits())) == ref["limits"]
    assert length(ref["rows"]) == 20

    pid =
      start_provider(fn conn ->
        {request, conn} = request(conn)

        if row = Process.get(:expected) do
          assert request == row["request"]
          send(self(), :called)
          Plug.Conn.send_resp(conn, row["status"], Jason.encode!(row["body"]))
        else
          Plug.Conn.send_resp(conn, 200, Jason.encode!(%{statusCode: 201}))
        end
      end)

    for row <- ref["rows"] do
      Process.put(:expected, row)

      result =
        invoke(fn -> Hosted.send(pid, row["subscription"], row["data"], row["settings"]) end)

      expected = if row["error"], do: {:error, row["error"]}, else: {:ok, row["value"]}
      assert result == expected
      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end

    rows = Hosted.send_many(pid, [ref["sub"], %{}, ref["sub"]], ref["payload"], nil)

    actual =
      Enum.map(rows, fn
        %{error: e} = row -> %{row | error: error(e)}
        row -> row
      end)

    assert Jason.decode!(Jason.encode!(actual)) == ref["batch"]
  end

  test "published hosted push VAPID key caching, concurrency and recovery", %{ref: ref} do
    counter = :atomics.new(1, [])
    parent = self()

    pid =
      start_provider(fn conn ->
        {req, conn} = request(conn)
        send(parent, {:post, req})

        if :atomics.add_get(counter, 1, 1) == 1 do
          Plug.Conn.send_resp(conn, 503, Jason.encode!(%{error: "wait"}))
        else
          Process.sleep(50)
          Plug.Conn.send_resp(conn, 200, Jason.encode!(%{publicKey: "test-key"}))
        end
      end)

    assert {:error, ref["rejected"]} == invoke(fn -> Hosted.generate_vapid_keys(pid) end)
    assert :ok = Hosted.configure(pid, nil)
    assert Hosted.get_public_key(pid) == ref["before"]
    assert {:error, ref["failed"]} == invoke(fn -> Hosted.fetch_public_key(pid) end)
    tasks = for _ <- 1..12, do: Task.async(fn -> Hosted.fetch_public_key(pid) end)
    assert Task.await_many(tasks) == ref["keys"]
    assert Hosted.get_public_key(pid) == ref["after"]
    assert Hosted.fetch_public_key(pid) == ref["after"]
    assert :atomics.get(counter, 1) == 2
    assert length(ref["requests"]) == 2
    for req <- ref["requests"], do: assert_received({:post, ^req})
  end
end
