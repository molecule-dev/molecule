defmodule MoleculeWeb.TagTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 17})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  alias Molecule.{Permissions, Tags}
  defp normalize(rows) when is_list(rows), do: Enum.map(rows, &normalize/1)

  defp normalize(row) when is_map(row) do
    Map.new(row, fn
      {key, stamp} when key in ~w(createdAt updatedAt taggedAt) ->
        assert {:ok, _, 0} = DateTime.from_iso8601(stamp)
        {key, :timestamp}

      {key, v} ->
        {key, normalize(v)}
    end)
  end

  defp normalize(v), do: v

  defp substitute(value, ids),
    do:
      Enum.reduce(ids, Jason.encode!(value), fn {k, v}, s -> String.replace(s, k, v) end)
      |> Jason.decode!()

  test "published tag administration, stable slugs, ranked usage, owner checks and cascade deletion" do
    tokens =
      for _ <- 1..2, into: %{} do
        signup =
          request(:post, "/api/users", %{
            email: Ecto.UUID.generate() <> "@example.test",
            name: "Ada",
            password: Ecto.UUID.generate()
          })

        assert signup.status == 201
        {Jason.decode!(signup.resp_body)["user"]["id"], signup.resp_cookies["token"].value}
      end

    users = Map.keys(tokens)

    [a, _] = users
    target = Ecto.UUID.generate()
    Tags.register("product", fn ctx -> ctx.userId == a and ctx.resourceId == target end)
    Permissions.set_provider(Permissions.Custom, start_supervised!(Permissions.Custom))
    Permissions.create_role(%{"name" => "editor", "permissions" => []})
    Permissions.add_permission("editor", %{"resource" => "tag", "action" => "manage"})
    Permissions.assign("user:" <> a, "editor")

    on_exit(fn ->
      Tags.unregister("product")
      Molecule.Bond.unbond("permissions")
    end)

    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/tags.mjs", __DIR__) | users ++ [target]
      ])

    ref = Jason.decode!(raw)
    assert length(ref) == 30

    _ids =
      Enum.reduce(ref, %{}, fn c, ids ->
        method = String.to_existing_atom(c["method"])
        path = Enum.reduce(ids, c["path"], fn {key, v}, path -> String.replace(path, key, v) end)

        conn =
          request(
            method,
            "/api" <>
              path <> if(method == :get, do: "?" <> URI.encode_query(c["input"]), else: ""),
            if(method == :get, do: %{}, else: substitute(c["input"], ids)),
            tokens[c["user"]]
          )

        assert conn.status == c["result"]["status"]

        result =
          if conn.status == 204 do
            assert conn.resp_body == ""
            nil
          else
            Jason.decode!(conn.resp_body)
          end

        expected = c["result"]["body"]

        ids =
          if conn.status == 201 do
            assert {:ok, _} = Ecto.UUID.cast(result["id"])
            if c["path"] == "/tags", do: on_exit(fn -> Tags.delete(result["id"]) end)
            Map.put(ids, expected["id"], result["id"])
          else
            ids
          end

        assert normalize(result) == normalize(substitute(expected, ids))
        ids
      end)
  end

  test "ownership resolver failure and absent administrator claims deny writes" do
    for claim <- [
          %{"role" => "admin"},
          %{"roles" => ["admin"]},
          %{"permissions" => ["tag:manage"]},
          %{"isAdmin" => true}
        ] do
      refute Tags.admin?(claim)
      assert Tags.admin?(Map.put(claim, "userId", "a"))
    end

    refute Tags.admin?(%{"userId" => "a", "isAdmin" => "true"})
    Tags.register("throw", fn _ -> raise "unavailable" end)
    refute Tags.authorized?("throw", "x", "a")
    assert Tags.unregister("throw")
    refute Tags.authorized?("throw", "x", "a")
  end
end
