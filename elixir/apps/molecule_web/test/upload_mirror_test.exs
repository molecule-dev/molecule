defmodule MoleculeWeb.UploadMirrorTest do
  use ExUnit.Case
  alias Molecule.Uploads.Mirror
  defp json(v), do: Jason.decode!(Jason.encode!(v))
  defp fail(name), do: if(Process.get(:offline) == name, do: raise("offline"))
  defp log(key, v), do: Process.put(key, Process.get(key, []) ++ [v])
  defp take(key), do: Process.delete(key) || []

  def store(name, _, stream, _) do
    assert Enum.join(stream) == "abcxyz"
    fail(name)
    {:ok, %{id: if(name == "first", do: "α.test", else: "A/B"), size: 6}}
  end

  def delete(name, file) do
    log(:seen, ["delete", name, file.id])
    :ok
  end

  def abort_upload(name, file) do
    log(:seen, ["abort", name, file.id])
    :ok
  end

  def get_file(name, id) do
    log(:seen, ["get", name, id])
    fail(name)
    [name]
  end

  def head_file("first", id), do: %{key: id}
  def head_file("second", _), do: nil

  test "published mirror IDs, required rollback, optional failures, fallback reads and cleanup" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/upload-mirror.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    first = %{name: "first", provider: {__MODULE__, "first"}}
    second = %{name: "second", provider: {__MODULE__, "second"}, required: false}
    assert length(ref["errors"]) == 4

    for {targets, e} <-
          Enum.zip(
            [[], [first, first], [%{name: "bad name"}], [%{name: "absent"}]],
            ref["errors"]
          ) do
      assert_raise ArgumentError, e, fn -> Mirror.new(targets: targets) end
    end

    cfg =
      Mirror.new(
        targets: [first, second],
        on_target_failure: fn x ->
          log(:errors, [x.target, x.operation, Exception.message(x.error)])
        end
      )

    assert json(Mirror.targets(cfg)) == ref["targets"]

    for [id, parsed, valid] <- ref["ids"] do
      assert json(Mirror.parse_id(id)) == parsed
      assert Mirror.mirror_id?(id) == valid
      if valid, do: assert(Mirror.encode_mirror_id(Mirror.parse_id(id)) == id)
    end

    for row <- ref["ops"] do
      Process.put(:offline, row["failure"])

      actual =
        case Mirror.store(cfg, "part", ["abc", "xyz"], %{
               filename: "note",
               encoding: "7bit",
               mime_type: "text/plain"
             }) do
          {:ok, file} -> json(Map.take(file, [:id, :size, :uploaded]))
          {:error, e} -> Exception.message(e)
        end

      assert actual == row["result"]
      assert take(:seen) == row["seen"]
      assert take(:errors) == row["failures"]
    end

    Process.put(:offline, "first")

    for row <- ref["reads"] do
      assert Enum.join(Mirror.get_file(cfg, row["key"])) == row["value"]
      assert take(:seen) == row["seen"]
      assert take(:errors) == row["failures"]
    end

    assert json(Mirror.locate(cfg, ref["id"])) == ref["locations"]
    assert :ok = Mirror.delete_file(cfg, hd(ref["reads"])["key"])
    assert :ok = Mirror.abort_upload(cfg, %{id: ref["id"]})
    assert take(:seen) == ref["seen"]
  end
end
