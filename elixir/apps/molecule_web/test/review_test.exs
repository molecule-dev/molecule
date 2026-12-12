defmodule MoleculeWeb.ReviewTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 14})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  defp normalize(%{"id" => id, "createdAt" => created, "updatedAt" => updated} = row) do
    assert {:ok, ^id} = Ecto.UUID.cast(id)
    for stamp <- [created, updated], do: assert(match?({:ok, _, 0}, DateTime.from_iso8601(stamp)))
    Map.drop(row, ["id", "createdAt", "updatedAt"])
  end

  defp normalize(%{"data" => data} = page), do: %{page | "data" => Enum.map(data, &normalize/1)}
  defp normalize(v), do: v

  test "published review ownership, rating distributions, sorting and idempotent votes" do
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

    on_exit(fn ->
      Molecule.Database.delete_many("reviews", [
        %{"field" => "userId", "operator" => "in", "value" => users}
      ])
    end)

    target = Ecto.UUID.generate()

    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/reviews.mjs", __DIR__) | users ++ [target]
      ])

    ref = Jason.decode!(raw)
    assert length(ref) == 21

    ids =
      Enum.reduce(ref, %{}, fn c, ids ->
        method = String.to_existing_atom(c["method"])
        path = Enum.reduce(ids, c["path"], fn {key, v}, path -> String.replace(path, key, v) end)

        conn =
          request(
            method,
            "/api" <>
              path <> if(method == :get, do: "?" <> URI.encode_query(c["input"]), else: ""),
            if(method == :get, do: %{}, else: c["input"]),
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
        assert normalize(result) == normalize(expected)

        cond do
          conn.status == 201 ->
            Map.put(ids, expected["id"], result["id"])

          result["id"] ->
            assert ids[expected["id"]] == result["id"]
            ids

          result["data"] ->
            assert Enum.map(expected["data"], &ids[&1["id"]]) ==
                     Enum.map(result["data"], & &1["id"])

            ids

          true ->
            ids
        end
      end)

    assert map_size(ids) == 2
  end
end
