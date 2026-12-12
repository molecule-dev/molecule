defmodule MoleculeWeb.FilesystemTest do
  use ExUnit.Case
  alias Molecule.Uploads.Filesystem, as: Store
  alias Molecule.Uploads.UploadAbortedError
  @moduletag :tmp_dir
  defp bytes(stream),
    do: Enum.to_list(stream) |> IO.iodata_to_binary() |> Base.encode16(case: :lower)

  test "published filesystem multipart bytes, metadata, refusal, invalid IDs, symlinks, deletion and abort",
       %{tmp_dir: tmp} do
    dir = Path.join(tmp, "npm")

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/filesystem.mjs", __DIR__)],
        env: [{"FILE_UPLOAD_PATH", dir}]
      )

    ref = Jason.decode!(raw)
    opts = [path: Path.join(tmp, "beam")]
    assert :ok = Store.ping(opts)
    assert File.read!(Path.join(opts[:path], ".gitignore")) == ref["ignore"]
    assert length(ref["rows"]) == 4

    for row <- ref["rows"] do
      i = row["input"]
      info = %{filename: i["filename"], encoding: i["encoding"], mime_type: i["mimeType"]}

      case Store.store(opts, "part", ["abc", <<0, 255>>], info) do
        {:error, {code, key, message}} ->
          assert [code, key, message] == row["error"]

        {:ok, file} ->
          assert {:ok, _} = Ecto.UUID.cast(file.id)
          assert Jason.decode!(Jason.encode!(Map.delete(file, :id))) == row["saved"]
          assert bytes(Store.get_file(opts, file.id)) == row["bytes"]
          assert bytes(Store.get_file_stream(opts, file.id)) == row["stream"]
          assert bytes(Store.get_file([path: dir], row["id"])) == row["bytes"]
          assert :ok = Store.delete(opts, file)
          assert is_nil(Store.get_file(opts, file.id))
      end
    end

    assert length(ref["rejected"]) == 6

    for row <- ref["rejected"] do
      id = row["id"]
      assert is_nil(Store.get_file([path: dir], id)) == row["absent"]

      assert_raise if(row["error"] == "Invalid file ID", do: ArgumentError, else: RuntimeError),
                   row["error"],
                   fn -> Store.get_file_stream([path: dir], id) end

      expected = if row["deletion"] == "ENOENT", do: {:error, :enoent}, else: :ok
      assert Store.delete_file([path: dir], id) == expected
    end

    stream =
      Stream.map(["abc", :cancel], fn
        :cancel -> raise UploadAbortedError
        chunk -> chunk
      end)

    assert_raise UploadAbortedError, ref["abort"], fn ->
      Store.store(opts, "part", stream, %{mime_type: "text/plain"})
    end

    assert File.ls!(opts[:path]) == [".gitignore"]
  end

  test "file replacement between lookup and enumeration fails closed", %{tmp_dir: tmp} do
    opts = [path: tmp]
    assert {:ok, file} = Store.store(opts, "part", ["abc"], %{mime_type: "text/plain"})
    stream = Store.get_file(opts, file.id)
    path = Path.join(tmp, file.id)
    File.rename!(path, path <> ".old")
    File.write!(path, "replacement")
    assert_raise File.Error, fn -> Enum.to_list(stream) end
  end
end
