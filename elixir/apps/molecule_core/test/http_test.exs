defmodule Molecule.HTTPTest do
  use ExUnit.Case
  alias Molecule.{HTTP, Activity, Bond}
  alias Molecule.HTTP.Axios

  setup_all do
    port =
      Port.open({:spawn_executable, System.find_executable("node")}, [
        :binary,
        :exit_status,
        {:line, 65536},
        {:args, [Path.expand("../../../reference/http.mjs", __DIR__)]}
      ])

    receive do
      {^port, {:data, {:eol, line}}} -> %{npm: Jason.decode!(line)}
      {^port, {:exit_status, status}} -> flunk("Node fixture exited with #{status}")
    after
      10000 -> flunk("HTTP fixture timeout")
    end
  end

  setup do
    old = Bond.get("logger")

    on_exit(fn ->
      for key <- ~w(http-client activity-sink logger), do: Bond.unbond(key)
      if old, do: Bond.bond("logger", old)
    end)
  end

  defp json(v), do: Jason.decode!(Jason.encode!(v))

  defp exercise(op, path, opts) do
    case op do
      "get" ->
        HTTP.get(path, opts)

      "delete" ->
        HTTP.delete(path, opts)

      verb ->
        apply(HTTP, String.to_existing_atom(verb), [path, opts["body"], Map.delete(opts, "body")])
    end
  rescue
    e in HTTP.Error ->
      Map.from_struct(e) |> Map.drop([:__exception__]) |> Map.reject(fn {_, v} -> is_nil(v) end)
  end

  for mode <- ~w(default fetch axios) do
    @mode mode
    test "published #{@mode} HTTP methods, URLs, response data, redirect and timeout errors", %{
      npm: n
    } do
      refute HTTP.has_client?()

      client =
        case @mode do
          "default" -> HTTP.get_client()
          "fetch" -> {HTTP.Client, :fetch}
          "axios" -> {Axios, start_supervised!({Axios, []})}
        end

      if @mode != "default" do
        HTTP.set_client(client)
        assert HTTP.has_client?()
        assert client == HTTP.get_client()
      end

      signal = make_ref()
      send(self(), {:abort, signal})
      abort = assert_raise HTTP.Error, fn -> HTTP.get(n["baseURL"] <> "/slow", signal: signal) end
      assert [abort.message, abort.code, abort.isAborted] == n[@mode <> "Abort"]

      for [op, path, opts, expected] <- n[@mode] do
        actual = exercise(op, path, Map.put(opts, "baseURL", n["baseURL"]))
        assert json(actual) == expected
      end
    end
  end

  test "published Axios defaults, ordered interceptors and removal", %{npm: n} do
    parent = start_supervised!({Axios, []})
    {:ok, pid} = Axios.create(parent, baseURL: n["baseURL"])
    HTTP.set_client({Axios, pid})
    remove = Axios.intercept(pid, :request, &Map.put(&1, "headers", %{"x-flag" => "first"}))
    Axios.intercept(pid, :response, &Map.put(&1, :marker, 1))
    Axios.intercept(pid, :error, &%{&1 | message: "logged"})
    assert json(HTTP.get("/echo")) == n["before"]
    remove.()
    assert json(HTTP.get("/echo")) == n["after"]
    assert_raise HTTP.Error, n["error"], fn -> HTTP.get("/error") end
    Agent.stop(pid)
  end

  test "published HTTP activity sink headers, delivery and warning on rejection", %{npm: n} do
    parent = self()
    Bond.bond("logger", fn level, [message] -> send(parent, {level, message}) end)

    for path <- ["", "/activity", "/activity/error"] do
      url = if path == "", do: "", else: n["baseURL"] <> path
      Activity.set_sink({Activity.HTTP, [url: url, token: "local", app_id: "test"]})
      assert :ok = Activity.record(%{type: "email"})
    end

    assert_received {:debug,
                     "[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST"}

    assert_received {:warn, msg}
    assert [["warn", msg]] == n["logs"]
    assert HTTP.get(n["baseURL"] <> "/events").data == n["events"]
  end
end
