defmodule MoleculeWeb.CommentTest do
  use ExUnit.Case
  import Plug.Test
  import Plug.Conn

  defp request(method, path, body, token \\ nil) do
    conn =
      conn(method, path, Jason.encode!(body))
      |> Map.put(:remote_ip, {192, 0, 2, 12})
      |> put_req_header("content-type", "application/json")

    conn = if token, do: put_req_cookie(conn, "token", token), else: conn
    MoleculeWeb.Endpoint.call(conn, [])
  end

  alias Molecule.Comments

  defp normalize(%{"data" => rows} = page, ids, base),
    do: %{page | "data" => Enum.map(rows, &normalize(&1, ids, base))}

  defp normalize(%{"id" => id} = row, ids, base) do
    assert {:ok, ^id} = Ecto.UUID.cast(id)

    Map.new(row, fn
      {k, v} when k in ["id", "parentId"] and is_binary(v) ->
        {k, Map.get(ids, v, v)}

      {k, v} when k in ["createdAt", "updatedAt", "editedAt"] and is_binary(v) ->
        assert {:ok, _, 0} = DateTime.from_iso8601(v)
        {k, :timestamp}

      {"number", n} ->
        {"number", n - base}

      other ->
        other
    end)
  end

  defp normalize(v, _, _), do: v

  test "published comment threads, persistent numbering, guest authors and scoped access policies" do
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

    [a, b] = users = Map.keys(tokens)
    target = Ecto.UUID.generate()

    on_exit(fn ->
      Comments.unregister("article")

      Molecule.Database.delete_many("comments", [
        %{"field" => "resourceId", "operator" => "=", "value" => target}
      ])
    end)

    {raw, 0} =
      System.cmd("node", [
        Path.expand("../../../reference/comments.mjs", __DIR__) | users ++ [target]
      ])

    ref = Jason.decode!(raw)
    assert length(ref["cases"]) == 21

    {ids, base} =
      Enum.reduce(Enum.with_index(ref["cases"]), {%{}, nil}, fn {c, index}, {ids, base} ->
        if index == ref["restricted"] do
          Comments.register("article", fn ctx ->
            ctx.viewerId == a or (ctx.action == :moderate and ctx.viewerId == b)
          end)

          refute Comments.allowed?("other", target, :read, a)
        end

        if index == ref["unrestricted"] do
          expected = ref["numbered"]
          assert normalize(Comments.by_number(base + 1), %{}, base) == normalize(expected, ids, 0)
          assert Comments.number(ids[expected["id"]]) == base + 1

          assert Comments.numbers(Map.values(ids)) ==
                   Map.new(ref["numbers"], fn [k, n] -> {ids[k], n + base} end)

          Comments.unregister("article")
        end

        method = String.to_existing_atom(c["method"])
        query = if method == :get, do: "?" <> URI.encode_query(c["input"]), else: ""
        path = Enum.reduce(ids, c["path"], fn {key, v}, path -> String.replace(path, key, v) end)

        input =
          if parent = c["input"]["parentId"],
            do: Map.put(c["input"], "parentId", Map.get(ids, parent, parent)),
            else: c["input"]

        conn =
          request(
            method,
            "/api" <> path <> query,
            if(method == :get, do: %{}, else: input),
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

        {ids, base} =
          if conn.status == 201 do
            assert get_resp_header(conn, "ratelimit-limit") == ["100"]
            {Map.put(ids, expected["id"], result["id"]), base || result["number"] - 1}
          else
            {ids, base}
          end

        assert normalize(result, %{}, base) == normalize(expected, ids, 0)
        {ids, base}
      end)

    assert map_size(ids) == 2
    assert is_nil(Comments.by_number(base + 1))
    assert is_nil(Comments.by_number(0))

    for {k, uid, input} <- [
          {"guest", a, %{"body" => "third"}},
          {"anonymous", nil, %{"body" => " hi ", "authorName" => " Guest "}}
        ] do
      row = Comments.create("article", target, uid, input)
      assert normalize(row, %{}, base) == normalize(ref[k], %{ref[k]["id"] => row["id"]}, 0)
    end
  end

  test "concurrent guest comments get unique permanent numbers and reject unrelated parents" do
    target = Ecto.UUID.generate()

    on_exit(fn ->
      Molecule.Database.delete_many("comments", [
        %{"field" => "resourceId", "operator" => "=", "value" => target}
      ])

      Comments.unregister("*")
    end)

    input = %{"body" => "text", "authorName" => "Ada"}

    rows =
      1..8
      |> Task.async_stream(fn _ -> Comments.create("post", target, nil, input) end,
        max_concurrency: 3,
        timeout: 20000
      )
      |> Enum.map(fn {:ok, row} -> row end)

    assert length(Enum.uniq_by(rows, & &1["number"])) == 8
    assert Comments.count("post", target) == 8
    first = hd(rows)

    assert_raise Comments.AccessError, fn ->
      Comments.create("note", target, nil, Map.put(input, "parentId", first["id"]))
    end

    assert Comments.count("note", target) == 0
    refute Comments.delete(first["id"], "moderator")
    Comments.register("*", fn ctx -> ctx.action == :moderate and ctx.viewerId == "moderator" end)
    assert Comments.delete(first["id"], "moderator")
    assert is_nil(Comments.by_number(first["number"]))
  end
end
