defmodule MoleculeWeb.UploadsTest do
  use ExUnit.Case
  import Plug.Conn
  import Plug.Test
  alias Molecule.{Bond, Uploads}
  alias MoleculeWeb.{Upload, BodyParser}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/uploads.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    old = BodyParser.upload_factory()
    prev = Bond.get("uploads")
    Bond.unbond("uploads")

    on_exit(fn ->
      if prev, do: Uploads.set_provider(prev), else: Bond.unbond("uploads")

      if old,
        do: BodyParser.set_upload_factory(old),
        else: Bond.unbond("middleware:body-parser:upload-factory")
    end)
  end

  test "published upload refusal and download headers protect active content", %{ref: ref} do
    assert %Uploads.UploadAbortedError{}.message == ref["aborted"]

    for row <- ref["values"] do
      type = row["type"]
      assert Uploads.base_type(type) == row["base"]
      assert Uploads.blocked?(type) == row["blocked"]
      assert Uploads.inline?(type) == row["inline"]
      e = Uploads.refusal(type)

      assert (e && ["UploadRefusedError", e.status, e.errorKey, e.message, e.values]) ==
               row["error"]

      assert Uploads.refusal(type, true) == row["allowed"]
    end

    for row <- ref["responses"] do
      response = Uploads.send_upload(conn(:get, "/"), ["abc", "def"], row["options"])
      assert response.resp_body == row["body"]
      for {key, value} <- row["headers"], do: assert(get_resp_header(response, key) == [value])
    end
  end

  def store(pid, field, stream, info) do
    send(pid, {:stored, info, Enum.join(stream)})
    {:ok, %{"id" => info.filename, "fieldname" => field}}
  end

  def delete(pid, file) do
    send(pid, {:deleted, file["id"]})
    if file["id"] == "keep", do: {:error, :missing}, else: :ok
  end

  defp upload do
    conn(
      :post,
      "/",
      "--test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"f\"\r\nContent-Type: text/html\r\n\r\ntest\r\n--test--\r\n"
    )
    |> put_req_header("content-type", "multipart/form-data; boundary=test")
  end

  test "published upload provider dispatch, lazy multipart storage and failed deletions", %{
    ref: ref
  } do
    refute Uploads.has_provider?()
    assert_raise ArgumentError, ref["missing"], &Uploads.get_provider/0

    assert_raise ArgumentError, ref["listed"], fn ->
      Uploads.receive_uploads(%{"field" => "file", "types" => ["text/html"]})
    end

    parser = Uploads.receive_uploads(%{"field" => "file"})
    BodyParser.set_upload_factory(&Upload.factory/1)
    Uploads.set_provider({__MODULE__, self()})
    assert Uploads.has_provider?()
    blocked = parser.(upload())
    assert blocked.status == 415
    assert Jason.decode!(blocked.resp_body)["errorKey"] == "uploads.error.fileTypeBlocked"
    refute_received {:stored, _, _}

    allowed =
      Uploads.receive_uploads(%{
        "field" => "file",
        "types" => ["text/html"],
        "allowActiveTypes" => true
      }).(upload())

    assert_received {:stored, %{allow_active_types: true}, "test"}
    assert [%{"id" => "f"}] = Uploads.get_uploads(allowed, "file")
    send_resp(allowed, 409, "failed")
    assert_received {:deleted, "f"}

    c =
      Enum.reduce(Enum.chunk_every(ref["files"], 2), conn(:post, "/"), fn files, acc ->
        BodyParser.put_uploads(acc, hd(files)["fieldname"], files)
      end)

    assert Uploads.get_uploads(c) == ref["files"]
    assert Uploads.discard_uploads(c) |> Uploads.get_uploads() == ref["remaining"]
    for id <- ref["deleted"], do: assert_received({:deleted, ^id})
  end
end
