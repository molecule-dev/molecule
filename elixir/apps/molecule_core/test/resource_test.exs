defmodule Molecule.ResourceTest do
  use ExUnit.Case
  alias Molecule.{Resource, Database}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/resource.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published session, parameter and pagination helpers", %{ref: ref} do
    for [v | expected] <- ref["helpers"] do
      assert [
               Resource.get_user_id(%{"userId" => v}),
               Resource.get_param_id(%{"id" => v}),
               Resource.query_string(v),
               Resource.query_limit(v),
               Resource.query_limit(v, 7),
               Resource.query_offset(v)
             ] == expected
    end
  end

  defp schema(%{"title" => value}) when is_binary(value), do: {:ok, %{"title" => value}}

  defp schema(props) do
    kind = if Map.has_key?(props, "title"), do: "number", else: "undefined"
    {:error, [%{path: ["title"], message: "Invalid input: expected string, received " <> kind}]}
  end

  defp dates(data) when is_list(data), do: Enum.map(data, &dates/1)

  defp dates(data) when is_map(data) do
    Map.new(data, fn
      {k, v} when k in ["createdAt", "updatedAt"] ->
        assert {:ok, %DateTime{microsecond: {_, 3}}, 0} = DateTime.from_iso8601(v)
        {k, :timestamp}

      {k, v} ->
        {k, dates(v)}
    end)
  end

  defp dates(data), do: data

  test "published resource CRUD, metadata, validation, cursors and error envelopes", %{ref: ref} do
    table = "notes_" <> String.replace(Ecto.UUID.generate(), "-", "")
    quote = if Database.repo() == Molecule.Database.MySQL, do: "`", else: "\""

    Database.query(
      "CREATE TABLE #{table} (id VARCHAR(64) PRIMARY KEY,title TEXT,#{quote}createdAt#{quote} TEXT,#{quote}updatedAt#{quote} TEXT)"
    )

    on_exit(fn -> Database.query("DROP TABLE IF EXISTS #{table}") end)
    resource = %{name: "Note", table_name: table, schema: &schema/1}
    Code.ensure_loaded!(Resource)

    for [method, input, expected] <- ref["cases"] do
      actual =
        apply(Resource, String.to_existing_atom(method), [resource, input])
        |> Jason.encode!()
        |> Jason.decode!()

      assert dates(actual) == dates(expected)
    end

    assert %{statusCode: 201, body: %{props: %{"id" => id, "createdAt" => ts, "updatedAt" => ts}}} =
             Resource.create(resource, %{"props" => %{"title" => "Generated"}})

    assert {:ok, ^id} = Ecto.UUID.cast(id)
    assert %{body: %{props: %{"createdAt" => ^ts}}} = Resource.read(resource, %{"id" => id})
  end

  alias Molecule.Resource.Route

  def run(allowed, {:consume, key, 1, []}) do
    send(self(), {:limit, key})
    %{allowed: allowed, total: 3, remaining: 0, resetAt: DateTime.from_unix!(1001, :millisecond)}
  end

  test "published Plug mapping, authorization, error disclosure and rate limits", %{ref: ref} do
    original = Molecule.Bond.get("rate-limit")

    on_exit(fn ->
      if original,
        do: Molecule.Bond.bond("rate-limit", original),
        else: Molecule.Bond.unbond("rate-limit")
    end)

    conn = %{Plug.Test.conn(:get, "/") | body_params: %{"name" => "original"}}
    fallback = %{status: 500, errorKey: "failure", message: "Save failed."}

    for {name, expected} <- ref["routes"] do
      result =
        case name do
          "auth" ->
            Route.authenticate(conn)

          "require" ->
            {:error, res} = Route.require_user(conn)
            res

          "forbidden" ->
            Route.send_forbidden(conn)

          "missing" ->
            Route.send_not_found(conn)

          "invalid" ->
            Route.send_validation_error(conn, "invalid", [
              %{path: ["a", 0], message: "required"},
              %{path: ["b"], message: "wrong"}
            ])

          "fallback" ->
            Route.respond_error(conn, RuntimeError.exception("private"), fallback)

          "tagged" ->
            Route.respond_error(
              conn,
              %{statusCode: 409, message: "Conflict", errorKey: "conflict"},
              fallback
            )

          v when v in ["accepted", "limited"] ->
            Molecule.RateLimit.set_provider({__MODULE__, v == "accepted"})
            res = Route.rate_limit(conn, "notes", if(v == "accepted", do: "alice"))
            assert_received {:limit, key}
            assert expected["key"] == key
            res

          _ ->
            Route.call(conn,
              handler: fn req, _ ->
                case name do
                  "error" -> raise "internal"
                  "pass" -> nil
                  "early" -> flunk()
                  _ -> %{statusCode: 201, body: req.body}
                end
              end,
              map_request: fn _, _ ->
                if name == "early",
                  do: %{response: %{statusCode: 403, body: %{error: "early"}}},
                  else: %{body: %{"name" => "mapped"}}
              end,
              map_response: fn response, req, _ ->
                Map.put(response, :headers, %{"X-Name" => req.body["name"]})
              end,
              on_error: fn c, e -> Plug.Conn.assign(c, :error, e) end
            )
        end

      assert result.assigns[:error] == expected["error"]
      assert result.status == expected["status"]
      assert result.halted == is_integer(result.status)
      assert (result.resp_body && Jason.decode!(result.resp_body)) == expected["body"]

      assert Map.drop(Map.new(result.resp_headers), ["cache-control", "content-type"]) ==
               expected["headers"]
    end
  end

  test "published resource field selection, partial inputs and response schemas", %{ref: ref} do
    alias Molecule.Resource.Schema
    base = Schema.base_props()

    shapes = %{
      "base" => base,
      "partial" => Schema.partial(base),
      "pick" => Schema.pick(base, ["createdAt"]),
      "resource" => Schema.resource(),
      "response" => Schema.response(base)
    }

    for [kind, data, valid, expected] <- ref["schemas"] do
      shape = Map.fetch!(shapes, kind)
      assert Schema.safe_parse(shape, data).success == valid

      if valid do
        assert Schema.validate(shape, data) == expected
      else
        assert_raise ArgumentError, expected, fn -> Schema.validate(shape, data) end
      end
    end
  end
end
