defmodule MoleculeWeb.UploadEncryptedTest do
  use ExUnit.Case
  alias Molecule.Uploads.{Encrypted, Filesystem}
  alias Molecule.Encryption.{AES, StreamError}
  @moduletag :tmp_dir
  test "published encrypted file IDs and bidirectional AES streams, unavailable keys and context refusal",
       %{tmp_dir: tmp} do
    pid = start_supervised!({AES, key: String.duplicate("ab", 32)})
    opts = [inner: {Filesystem, [path: tmp]}, encryption: {AES, pid}, chunk_bytes: 4096]
    info = %{filename: "sample", encoding: "7bit", mime_type: "application/octet-stream"}
    data = String.duplicate("A", 9123)
    assert {:ok, file} = Encrypted.store(opts, "résumé", [data], info)

    {raw, 0} =
      System.cmd(
        "node",
        [Path.expand("../../../reference/upload-encrypted.mjs", __DIR__), file.id],
        env: [{"FILE_UPLOAD_PATH", tmp}]
      )

    ref = Jason.decode!(raw)
    assert Base.encode16(:crypto.hash(:sha256, data), case: :lower) == ref["digest"]
    assert file.size == ref["size"]
    assert file.uploaded == ref["uploaded"]
    assert Enum.join(Encrypted.get_file(opts, ref["id"])) == data

    for [id, parsed, valid] <- ref["ids"] do
      assert Jason.decode!(Jason.encode!(Encrypted.parse_id(id))) == parsed
      assert Encrypted.encrypted_id?(id) == valid

      if valid,
        do: assert(Encrypted.encode_encrypted_id(parsed["context"], parsed["innerId"]) == id)
    end

    [invalid, missing, mismatch] = ref["errors"]

    for {patch, expected} <- [
          {[context: fn _ -> "" end], invalid},
          {[encryption: {__MODULE__, []}], missing}
        ] do
      assert {:error, e} = Encrypted.store(Keyword.merge(opts, patch), "x", [data], info)
      assert [e.name, e.message] == expected
    end

    e =
      assert_raise Encrypted.Error, fn ->
        Encrypted.get_file(opts, file.id, %{"expectContext" => "other"})
      end

    assert [e.name, e.message] == mismatch
    inner = Encrypted.parse_id(file.id).innerId
    assert "MOLAEAD2" <> _ = Enum.join(Encrypted.get_file(opts, inner))
    wrong = Encrypted.encode_encrypted_id("wrong", inner)
    assert_raise StreamError, fn -> Enum.join(Encrypted.get_file(opts, wrong)) end
    assert :ok = Encrypted.delete_file(opts, ref["id"])
    assert :ok = Encrypted.abort_upload(opts, file)
    assert is_nil(Encrypted.get_file(opts, file.id))
    assert File.ls!(tmp) == []
  end
end
