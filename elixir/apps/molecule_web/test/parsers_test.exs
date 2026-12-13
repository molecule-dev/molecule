defmodule MoleculeWeb.ParsersTest do
  use ExUnit.Case
  import Plug.Conn
  import Plug.Test
  alias MoleculeWeb.{RequestBody, Upload, BodyParser, CookieParser}
  alias Molecule.Uploads.S3

  defmodule Storage do
    @behaviour MoleculeWeb.Upload
    @impl true
    def store(pid, field, stream, info) do
      send(pid, {:stored, field, Enum.join(stream)})
      {:ok, %{"id" => info.filename}}
    end

    @impl true
    def delete(pid, file), do: send(pid, {:delete, file})
  end

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/parsers.mjs", __DIR__)])
    %{ref: Jason.decode!(json)}
  end

  test "signed cookies, rotation, JSON values, malformed encoding and duplicates match npm", %{
    ref: ref
  } do
    assert length(ref["cookies"]) == 3

    for c <- ref["cookies"] do
      parser = CookieParser.Signed.factory(c["secret"])
      conn = conn("GET", "/") |> put_req_header("cookie", ref["header"]) |> parser.()
      assert conn.req_cookies == c["cookies"]
      assert conn.private.signed_cookies == c["signed"]
      assert parser.(conn) == conn
    end

    for secret <- ["", [], ["ok", ""]] do
      assert_raise ArgumentError, "Cookie signing secrets must be nonempty", fn ->
        CookieParser.Signed.factory(secret)
      end
    end

    parser = CookieParser.Signed.factory(nil, decode: &String.upcase/1)
    assert parser.(put_req_header(conn("GET", "/"), "cookie", "a=v")).req_cookies == %{"a" => "V"}
  end

  defp post(type, body) do
    conn("POST", "/upload", body) |> put_req_header("content-type", type) |> RequestBody.parse()
  end

  test "form detection, byte limits, multipart dispatch and storage rollback match npm", %{
    ref: ref
  } do
    for [type, url, multi] <- ref["forms"] do
      assert RequestBody.url_encoded?(type) == url
      assert RequestBody.multipart?(type) == multi
    end

    for [n, formatted] <- ref["sizes"], do: assert(Upload.format_limit(n) == formatted)
    parser = Upload.factory(Map.put(ref["options"], "storage", fn -> {Storage, self()} end))
    assert length(ref["cases"]) == 10

    for c <- ref["cases"] do
      conn = parser.(post(c["type"], c["data"]))
      expected = c["result"]

      if expected["status"] == 200 do
        refute conn.halted
        assert_receive {:stored, "file", "hello"}
        assert conn.body_params == expected["payload"]["fields"]
        assert BodyParser.uploads(conn, "file") == expected["payload"]["files"]
        send_resp(conn, 422, "rejected")
        assert_receive {:delete, %{"id" => "demo.txt"}}
      else
        assert conn.halted
        assert conn.status == expected["status"]
        assert Jason.decode!(conn.resp_body) == expected["payload"]
        refute_received {:stored, _, _}
      end
    end
  end

  test "JSON keeps original bytes, enforces strict types and limits form counts", %{ref: ref} do
    assert length(ref["parsed"]) == 6

    for %{"type" => type, "data" => data, "result" => result} <- ref["parsed"] do
      conn = post(type, data)

      if result["status"] do
        assert conn.status == result["status"]
        assert Jason.decode!(conn.resp_body)["errorKey"] == result["errorKey"]
      else
        assert conn.body_params == result["body"]
        assert conn.private[:raw_body] == result["raw"]
      end
    end

    raw = "{ \"ok\": true }"
    conn = post("application/json", raw)
    assert conn.body_params == %{"ok" => true}
    assert conn.private.raw_body == raw
    assert post("application/json", "true").status == 400
    assert post("application/json", "{").status == 400
    assert post("application/json", String.duplicate("x", 2_097_153)).status == 413
    type = "application/x-www-form-urlencoded"
    assert post(type, "a=1&b=true&c=x+y").body_params == %{"a" => 1, "b" => true, "c" => "x y"}
    assert post(type, Enum.map_join(1..101, "&", &"k#{&1}=v")).status == 413
  end

  @tag :live
  test "a rejected Phoenix upload deletes its signed MinIO object", %{ref: ref} do
    bucket = "test-" <> Ecto.UUID.generate()

    opts = [
      bucket: bucket,
      url: "http://127.0.0.1:9010",
      access_key_id: "localtest",
      secret_access_key: "localtest",
      region: "us-east-1"
    ]

    assert {:ok, _} = S3.put(opts, bucket, "", "")

    try do
      c = hd(ref["cases"])
      parser = Upload.factory(Map.put(ref["options"], "storage", fn -> {Upload.S3, opts} end))
      conn = parser.(post(c["type"], c["data"]))
      assert [%{id: key, size: 5}] = BodyParser.uploads(conn)
      assert {:ok, "hello"} = S3.get(opts, bucket, key)
      send_resp(conn, 409, "conflict")
      assert {:error, {:http, 404}} = S3.get(opts, bucket, key)
    after
      S3.delete(opts, bucket, "")
    end
  end
end
