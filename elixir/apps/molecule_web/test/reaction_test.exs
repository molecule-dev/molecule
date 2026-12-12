defmodule MoleculeWeb.ReactionTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 13})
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

  test "published reaction routes, access policies, actor summaries and removal" do
    alias Molecule.Reactions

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

    [a, _] = users = Map.keys(tokens)
    target = Ecto.UUID.generate()

    on_exit(fn ->
      Molecule.Database.delete_many("reactions", [
        %{"field" => "resourceId", "operator" => "=", "value" => target}
      ])

      Reactions.unregister("article")
    end)

    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/reactions.mjs", __DIR__) | users ++ [target]
      ])

    ref = Jason.decode!(raw)
    assert length(ref["cases"]) == 18
    assert Reactions.default_types() == ref["types"]

    responses =
      for {c, index} <- Enum.with_index(ref["cases"]) do
        if index == ref["restricted"] do
          assert Reactions.counts("article", target) == ref["counts"]

          assert Enum.sort(Enum.map(Reactions.for_user("article", target, a), &normalize/1)) ==
                   Enum.sort(Enum.map(ref["own"], &normalize/1))

          Reactions.register("article", fn ctx -> ctx.viewerId == a end)
          assert Reactions.policies?()
          refute Reactions.allowed?("note", target, :read, a)
        end

        method = String.to_existing_atom(c["method"])
        query = if method == :delete, do: "?" <> URI.encode_query(c["input"]), else: ""

        conn =
          request(
            method,
            "/api" <> c["path"] <> query,
            if(method == :post, do: c["input"], else: %{}),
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

        assert normalize(result) == normalize(c["result"]["body"])
        result
      end

    assert Enum.at(responses, 4) == Enum.at(responses, 5)
  end
end
