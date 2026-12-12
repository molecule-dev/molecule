defmodule Molecule.StorageTest do
  use ExUnit.Case
  alias Molecule.{Search, Bond}
  alias Molecule.Uploads.S3
  alias Molecule.Vector.Chroma
  @moduletag :live

  setup do
    on_exit(fn -> Bond.unbond("search") end)
    %{name: "elixir-" <> Ecto.UUID.generate()}
  end

  for {module, opts} <- [
        {Search.Meilisearch, [url: "http://127.0.0.1:7700"]},
        {Search.Typesense,
         [url: "http://127.0.0.1:8108", headers: [{"x-typesense-api-key", "localtest"}]]}
      ] do
    @provider {module, opts}
    test "#{inspect(module)} indexes and searches a document", %{name: name} do
      Bond.bond("search", @provider)
      assert :ok = Search.create_index(name)

      try do
        assert :ok = Search.index(name, "abc", %{"title" => "an umbrella"})

        assert %{hits: [%{id: "abc", document: %{"title" => "an umbrella"}}], total: 1} =
                 Search.search(name, "umbrella")
      after
        Search.delete_index(name)
      end
    end
  end

  test "Chroma ranks the closest vector first", %{name: name} do
    opts = [url: "http://127.0.0.1:8100"]
    id = Chroma.create(opts, name)

    try do
      assert {:ok, _} = Chroma.upsert(opts, id, "far", [0.0, 1.0])
      assert {:ok, _} = Chroma.upsert(opts, id, "near", [1.0, 0.0])
      assert [{"near", zero}, {"far", distance}] = Chroma.nearest(opts, id, [1.0, 0.0], 2)
      assert zero == 0 and distance > 0
    after
      Chroma.delete(opts, name)
    end
  end

  test "signed MinIO object round trip preserves binary content", %{name: name} do
    opts = [
      url: "http://127.0.0.1:9010",
      access_key_id: "localtest",
      secret_access_key: "localtest",
      region: "us-east-1"
    ]

    key = "test/data.bin"
    body = <<0, 255, 1, 128>>
    assert {:ok, _} = S3.put(opts, name, "", "")

    try do
      assert {:ok, _} = S3.put(opts, name, key, body)
      assert {:ok, ^body} = S3.get(opts, name, key)
    after
      S3.delete(opts, name, key)
      S3.delete(opts, name, "")
    end

    assert {:error, {:http, 404}} = S3.get(opts, name, key)
  end
end
