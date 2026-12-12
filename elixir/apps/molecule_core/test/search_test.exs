defmodule Molecule.SearchTest do
  use ExUnit.Case
  alias Molecule.Search
  @moduletag :live
  @script Path.expand("../../../reference/search.mjs", __DIR__)
  defp run(kind, name, phase) do
    {raw, 0} = System.cmd("node", [@script, kind, name, phase])
    Jason.decode!(raw)
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()

  for {kind, provider} <- [
        {"meilisearch", Search.Meilisearch.new(host: "http://127.0.0.1:7700", api_key: "")},
        {"typesense",
         Search.Typesense.new(
           host: "127.0.0.1",
           port: 8108,
           protocol: "http",
           api_key: "localtest"
         )}
      ] do
    @kind kind
    @provider provider
    test "published #{@kind} and native search exchange indexes, schemas, documents, facets and suggestions" do
      {mod, opts} = @provider
      Search.set_provider(mod, opts)
      name = "shared-" <> Ecto.UUID.generate()
      on_exit(fn -> Molecule.Bond.unbond("search") end)

      try do
        ref = run(@kind, name, "create")
        assert Search.get_document(name, "seed") == ref["seed"]
        assert Search.get_document(name, "one") == ref["missing"]
        assert :ok = Search.create_index(name, ref["schema"])
        assert json(Search.bulk_index(name, [])) == ref["empty"]
        assert json(Search.bulk_index(name, ref["docs"])) == ref["bulk"]

        for {query, row} <- Enum.zip(ref["queries"], ref["rows"]) do
          actual = Search.search(name, query)
          assert is_integer(actual.processingTimeMs) and actual.processingTimeMs >= 0
          assert json(Map.delete(actual, :processingTimeMs)) == row
        end

        for [query, msg] <- ref["errors"],
            do: assert_raise(ArgumentError, msg, fn -> Search.search(name, query) end)

        assert json(Search.suggest(name, "umbr", ref["options"])) == ref["suggest"]
        assert :ok = Search.delete_document(name, "seed")
        actual = run(@kind, name, "read")
        assert actual == %{"doc" => hd(ref["docs"])["document"], "missing" => nil}
      after
        try do
          Search.delete_index(name)
        rescue
          RuntimeError -> :ok
        end
      end
    end
  end

  test "Typesense retries a failed node and Meilisearch distinguishes missing index from document" do
    {mod, opts} =
      Search.Typesense.new(
        nodes: [
          %{host: "first.test", port: 8108, protocol: "http"},
          %{host: "second.test", port: 8108, protocol: "http"}
        ],
        num_retries: 1,
        api_key: "fixture"
      )

    Req.Test.expect(:nodes, fn conn ->
      assert conn.host == "first.test"
      Plug.Conn.send_resp(conn, 503, "")
    end)

    Req.Test.expect(:nodes, fn conn ->
      assert conn.host == "second.test"
      Req.Test.json(conn, %{"id" => "a", "title" => "Ready"})
    end)

    assert mod.get_document([plug: {Req.Test, :nodes}] ++ opts, "demo", "a") == %{
             "title" => "Ready"
           }

    assert_raise RuntimeError, ~r/404/, fn ->
      Search.Meilisearch.get_document(
        [url: "http://127.0.0.1:7700"],
        "absent-" <> Ecto.UUID.generate(),
        "x"
      )
    end
  end
end
