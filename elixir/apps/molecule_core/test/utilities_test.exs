defmodule Molecule.UtilitiesTest do
  use ExUnit.Case
  alias Molecule.{Validation, SemanticSearch, StagingState, Bond}

  setup_all do
    path = Path.join(System.tmp_dir!(), "staging-" <> Ecto.UUID.generate())
    on_exit(fn -> File.rm_rf!(path) end)

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/utilities.mjs", __DIR__), path])

    %{npm: Jason.decode!(raw), path: path}
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()

  test "published staging state CRUD, ordering, corrupt state recovery and port allocation", %{
    npm: npm,
    path: path
  } do
    ref = npm["state"]
    assert StagingState.state_path(path) == ref["path"]
    assert StagingState.load_state(path) == ref["corrupt"]
    File.rm!(ref["path"])
    assert StagingState.load_state(path) == ref["initial"]

    for [record, rows, expected] <- ref["snapshots"] do
      StagingState.add_environment(path, record)
      assert StagingState.list_environments(path) == rows
      assert StagingState.get_environment(path, record["slug"]) == expected
    end

    assert json(StagingState.allocate_port(path, %{start: 20, end: 40})) == ref["ports"]

    assert_raise ArgumentError, ref["error"], fn ->
      StagingState.allocate_port(path, %{start: 20, end: 24})
    end

    StagingState.remove_environment(path, "2")
    assert StagingState.load_state(path) == ref["final"]
  end

  defp issue(path, kind),
    do: %{
      path: path,
      code: "invalid_type",
      expected: "string",
      message: "Invalid input: expected string, received " <> kind
    }

  defp schema(%{name: name, tags: tags}) when is_binary(name),
    do: {:ok, %{name: String.trim(name), tags: tags}}

  defp schema(%{name: n, tags: [v]}) when is_number(n) and is_boolean(v),
    do: {:error, [issue(["name"], "number"), issue(["tags", 0], "boolean")]}

  test "published validation helpers preserve schema transforms and indexed issue paths", %{
    npm: ref
  } do
    for [v, normal, strict, uuid] <- ref["values"] do
      assert Validation.email?(v) == normal
      assert Validation.email?(v, true) == strict
      assert Validation.uuid?(v, :v1_0_4) == uuid
    end

    data = %{name: " Alice ", tags: ["hello"], extra: 1}
    invalid = %{name: 12, tags: [true]}
    assert json(Validation.validate(&schema/1, data)) == ref["parsed"]
    assert json(Validation.safe_parse(&schema/1, data)) == ref["safe"]
    assert json(Validation.safe_parse(&schema/1, invalid).error.issues) == ref["invalid"]
    assert_raise Validation.Error, fn -> Validation.validate(&schema/1, invalid) end

    assert json(Validation.get_valid_props(%{schema: &schema/1, name: "user", props: data})) ==
             ref["valid"]

    assert_raise ArgumentError, ref["message"], fn ->
      Validation.get_valid_props(%{schema: &schema/1, name: "user", props: invalid})
    end
  end

  defp record(k, v), do: Process.put(:events, [[k, v] | Process.get(:events, [])])
  defp vector(s), do: [String.length(s), 1]

  def embed(_, input) do
    record("embed", input)
    %{embeddings: Enum.map(List.wrap(input.input), &vector/1)}
  end

  def embed_documents(_, texts) do
    record("documents", texts)
    Enum.map(texts, &vector/1)
  end

  def embed_query(_, text) do
    record("query", text)
    vector(text)
  end

  def list_collections(_), do: Process.get(:names, [])

  def create_collection(_, arg) do
    record("create", arg)
    Process.put(:names, [arg.name])
  end

  def upsert(_, arg) do
    record("upsert", arg)
    Process.put(:docs, arg.records)
  end

  def query(_, arg) do
    record("search", arg)
    for doc <- Process.get(:docs), do: %{record: doc, score: 0.9}
  end

  def delete(_, arg) do
    record("delete", arg)
    Process.put(:docs, Enum.reject(Process.get(:docs), &(&1.id in arg.ids)))
  end

  test "published semantic search selects model paths and preserves record metadata", %{npm: npm} do
    ref = npm["semantic"]
    empty = SemanticSearch.index_documents(%{collection: "demo", documents: []})
    on_exit(fn -> for t <- ["ai-embeddings", "ai-vector-store"], do: Bond.unbond_all(t) end)
    Molecule.AiEmbeddings.set_provider({__MODULE__, []})
    Molecule.AiVectorStore.set_provider({__MODULE__, []})
    docs = [%{id: "one", text: "Hi", metadata: %{lang: "en"}}, %{id: "two", text: "World"}]

    rows =
      Enum.flat_map([nil, "special"], fn model ->
        [
          SemanticSearch.index_documents(%{collection: "demo", documents: docs, model: model}),
          SemanticSearch.search(%{
            collection: "demo",
            query: "Hi",
            model: model,
            topK: 2,
            minScore: 0.5,
            filter: %{lang: "en"}
          })
        ]
      end)

    assert :ok = SemanticSearch.remove_documents(%{collection: "demo", ids: ["one"]})
    last = SemanticSearch.search(%{collection: "demo", query: "World"})
    assert json([empty | rows] ++ [last]) == ref["rows"]
    assert json(Enum.reverse(Process.get(:events))) == ref["log"]
  end
end
