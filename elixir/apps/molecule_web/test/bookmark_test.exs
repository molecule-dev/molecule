defmodule MoleculeWeb.BookmarkTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 10})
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

  setup do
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
      Molecule.Database.delete_many("bookmarks", [
        %{"field" => "userId", "operator" => "in", "value" => users}
      ])
    end)

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/bookmarks.mjs", __DIR__) | users])

    on_exit(fn ->
      Molecule.Database.delete_many("follows", [
        %{"field" => "followerId", "operator" => "in", "value" => users}
      ])
    end)

    %{ref: Jason.decode!(raw), tokens: tokens, users: users}
  end

  defp compare(cases, tokens) do
    for c <- cases do
      method = String.to_existing_atom(c["method"])
      query = if method == :get, do: "?" <> URI.encode_query(c["input"]), else: ""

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
  end

  test "published bookmark routes isolate owners and preserve idempotency, folders and filters",
       %{ref: ref, tokens: tokens} do
    assert length(ref["bookmarks"]) >= 24
    responses = compare(ref["bookmarks"], tokens)
    [first, again] = Enum.filter(responses, &match?(%{"resourceId" => "1"}, &1))
    assert first == again
  end

  test "published follow routes, public lists, actor isolation and batched counts", %{
    ref: ref,
    tokens: tokens,
    users: [a, b]
  } do
    alias Molecule.Follows
    assert length(ref["follows"]) == 18
    responses = compare(ref["follows"], tokens)
    assert Enum.at(responses, 3) == Enum.at(responses, 4)

    assert [
             Follows.following_count(a),
             Follows.follower_count("user", b),
             MapSet.to_list(Follows.followed_ids(a, "user", [b, a, b])),
             Follows.following?(nil, "user", b),
             MapSet.to_list(Follows.followed_ids(nil, "user", [a]))
           ] == ref["counts"]
  end
end
