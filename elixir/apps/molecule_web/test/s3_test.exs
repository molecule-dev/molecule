defmodule MoleculeWeb.S3Test do
  use ExUnit.Case
  alias MoleculeWeb.Upload.S3, as: Store
  alias Molecule.Uploads.S3
  @tag :live
  test "published S3 provider and Phoenix exchange prefixed objects, heads, deletion and protection reports on MinIO" do
    bucket = "files-" <> Ecto.UUID.generate()

    opts = [
      bucket: bucket,
      url: "http://127.0.0.1:9010",
      access_key_id: "localtest",
      secret_access_key: "localtest",
      region: "us-east-1",
      key_prefix: "docs/",
      checksum_algorithm: "SHA256"
    ]

    info = %{filename: "data.bin", encoding: "7bit", mime_type: "application/octet-stream"}
    assert {:ok, _} = S3.put(opts, bucket, "", "")
    on_exit(fn -> S3.delete(opts, bucket, "") end)
    assert :ok = Store.ping(opts)
    assert {:ok, file} = Store.store(opts, "item", ["abc", <<0, 255>>], info)
    on_exit(fn -> Store.delete(opts, file) end)
    assert file.size == 5
    assert "docs/" <> uuid = file.id

    for invalid <- [
          uuid,
          "docs/" <> String.upcase(uuid),
          "docs/../" <> uuid,
          file.id <> "\n",
          "other/" <> uuid
        ] do
      assert is_nil(Store.get_file(opts, invalid))
      assert is_nil(Store.head_file(opts, invalid))
      assert :ok = Store.delete_file(opts, invalid)
    end

    assert {:ok, resp} = S3.head(opts, bucket, file.id)
    assert ["attachment"] = Req.Response.get_header(resp, "content-disposition")
    assert ["application/octet-stream"] = Req.Response.get_header(resp, "content-type")
    head = Store.head_file(opts, file.id)
    assert head.bytes == 5
    assert is_binary(head.etag)

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/s3.mjs", __DIR__), bucket, file.id])

    ref = Jason.decode!(raw)
    other = ref["id"]
    on_exit(fn -> Store.delete_file(opts, other) end)
    assert ref["bytes"] == "61626300ff"
    assert_head(head, ref["head"])
    assert_head(Store.head_file(opts, other), ref["other"])
    assert ref["deleted"] == nil
    assert is_nil(Store.head_file(opts, file.id))
    assert is_nil(Store.get_file(opts, file.id))
    assert Enum.join(Store.get_file(opts, other)) == "abc" <> <<0, 255>>
    assert :ok = Store.delete_file(opts, other)
    assert is_nil(Store.head_file(opts, other))
    report = Store.describe_bucket_protection(opts)
    assert length(ref["rows"]) == 10
    [[p, _] | _] = ref["rows"]

    assert Jason.decode!(Jason.encode!(Map.delete(report, :checkedAt))) ==
             Map.delete(p, "checkedAt")

    for [row, expected] <- ref["rows"] do
      lock = row["objectLock"]

      protection = %{
        versioning: row["versioning"],
        objectLock: %{
          enabled: lock["enabled"],
          mode: lock["mode"],
          years: lock["years"],
          days: lock["days"]
        }
      }

      actual = Store.bucket_protection_meets(protection, %{mode: "COMPLIANCE", minDays: 730})
      assert Jason.decode!(Jason.encode!(actual)) == expected
    end

    for algorithm <- ~w(CRC32C CRC32 SHA1 none) do
      assert {:ok, stored} =
               Store.store(
                 Keyword.put(opts, :checksum_algorithm, algorithm),
                 "part",
                 ["123456789"],
                 info
               )

      assert ["123456789"] = Enum.to_list(Store.get_file(opts, stored.id))
      before = Store.get_file(opts, stored.id)
      assert {:ok, _} = S3.put(opts, bucket, stored.id, "987654321")
      assert_raise RuntimeError, ~r/412/, fn -> Enum.to_list(before) end
      assert :ok = Store.delete(opts, stored)
    end

    for lock <- [%{mode: "invalid", retainDays: 5}, %{mode: "COMPLIANCE", retainDays: 0}] do
      assert {:error, :invalid_object_lock} =
               Store.store(Keyword.put(opts, :object_lock, lock), "part", ["test"], info)
    end

    assert {:error, :invalid_object_lock} =
             Store.store(
               Keyword.merge(opts,
                 object_lock: %{mode: "GOVERNANCE", retainDays: 2},
                 checksum_algorithm: "none"
               ),
               "part",
               ["test"],
               info
             )

    config = Store.config_from_env(%{"AWS_REGION" => "us-west-1", "BUCKET_NAME" => bucket})

    assert S3.object_url(config, bucket, "a b") ==
             "https://#{bucket}.s3.us-west-1.amazonaws.com/a%20b"

    block = :binary.copy(<<0, 255>>, 2_621_440)
    assert {:ok, large} = Store.store(opts, "item", [block, block, "tail"], info)
    on_exit(fn -> Store.delete(opts, large) end)
    assert large.size == 10_485_764
    assert Store.head_file(opts, large.id).bytes == large.size
    assert Enum.join(Store.get_file(opts, large.id)) == block <> block <> "tail"
    assert :ok = Store.delete(opts, large)

    interrupted =
      Stream.concat([block, "a"], Stream.map([1], fn _ -> raise "stream interrupted" end))

    assert_raise RuntimeError, "stream interrupted", fn ->
      Store.store(opts, "item", interrupted, info)
    end

    assert {:ok, list} = S3.multipart(opts, :get, "", "", [], "?uploads=")
    refute list.body =~ "<Upload>"
    assert {:ok, _} = S3.delete(opts, bucket, "")
    assert {:error, :missing_bucket} = Store.head_file(opts, other)
  end

  defp assert_head(head, ref) do
    assert head.bytes == ref["bytes"]
    assert head.etag == ref["etag"]
    assert {:ok, dt, 0} = DateTime.from_iso8601(ref["lastModified"])
    assert DateTime.compare(dt, head.lastModified) == :eq
  end
end
