defmodule Molecule.RequestMiddlewareTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn
  alias Molecule.Middleware.{RequestLogging, Analytics, Validation}
  alias Molecule.{Logger, Bond}

  setup_all do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/request-middleware.mjs", __DIR__)])

    %{reference: Jason.decode!(raw)}
  end

  setup do
    owner = self()
    old = for k <- ~w(analytics logger), do: {k, Bond.get(k)}
    level = :persistent_term.get({Logger, :level}, nil)

    on_exit(fn ->
      if level, do: Logger.set_level(level), else: :persistent_term.erase({Logger, :level})
      for {k, p} <- old, do: if(p, do: Bond.bond(k, p), else: Bond.unbond(k))
    end)

    Logger.set_level("trace")
    Logger.set_logger(fn op, args -> send(owner, {:record, [to_string(op) | args]}) end)

    Bond.bond("analytics", %{
      track: fn e ->
        send(owner, {:record, e})
        if e.properties.status == 503, do: {:error, "failed"}, else: :ok
      end
    })

    :ok
  end

  defp json(x), do: Jason.decode!(Jason.encode!(x))

  for {mod, name} <- [{Analytics, "analytics"}, {RequestLogging, "request logging"}] do
    @plug mod
    test "published #{name} exclusions, timing, severity and failure handling", %{reference: ref} do
      assert length(ref["requests"]) == 8

      for row <- ref["requests"] do
        opts = [
          exclude_paths: row["excludePaths"] || ["/health"],
          clock: fn -> Process.get(:time) end,
          base_fields: %{region: "us"},
          resolve_fields: fn _, resp ->
            if resp.status == 500, do: raise("offline")
            %{region: "eu", tenant: 123}
          end
        ]

        Process.put(:time, 1000)
        c = conn(:post, row["path"] <> "?secret=hidden") |> @plug.call(@plug.init(opts))
        refute_received {:record, _}
        Process.put(:time, 1037)
        send_resp(c, row["status"], "ok")

        for event <- row["events"] do
          analytics = is_map(event) or hd(event) == "debug"

          if analytics == (@plug == Analytics) do
            assert_receive {:record, actual}, 1000
            assert json(actual) == event
          end
        end

        refute_receive {:record, _}, 10
      end
    end
  end

  test "published validation schemas, issue lists and pagination responses", %{reference: ref} do
    assert length(ref["validation"]) == 32

    for row <- ref["validation"] do
      {source, key} =
        Map.fetch!(
          %{
            "params" => {:params, :path_params},
            "query" => {:query, :query_params},
            "body" => {:body, :body_params}
          },
          row["source"]
        )

      schema =
        Map.fetch!(%{"id" => :id, "search" => :search, "pagination" => :pagination}, row["name"])

      c = conn(:post, "/") |> Map.put(key, row["input"]) |> Validation.call([{source, schema}])

      if row["status"] do
        assert c.halted
        assert c.status == row["status"]
        assert Jason.decode!(c.resp_body) == row["body"]
      else
        refute c.halted
        assert Map.fetch!(c, key) == row["result"]
        assert c.params == row["result"]
      end
    end

    assert json([
             Validation.success(1),
             Validation.error("bad"),
             Validation.error("bad", []),
             Validation.paginated([], 0, 1, 20),
             Validation.paginated(["x"], 21, 1, 20)
           ]) == ref["helpers"]

    c =
      conn(:post, "/")
      |> Validation.call(
        body: fn _ -> {:error, [%{field: "a.b"}]} end,
        params: fn _ -> flunk() end,
        status: 422,
        error_body: &%{issues: &1}
      )

    assert c.status == 422
    assert Jason.decode!(c.resp_body) == %{"issues" => [%{"field" => "a.b"}]}
  end
end
