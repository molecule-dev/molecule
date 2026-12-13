defmodule Molecule.SupabaseTest do
  use ExUnit.Case
  alias Molecule.{ExternalAuth, Bond}
  alias Molecule.ExternalAuth.Supabase

  test "published Supabase configuration, client resets and anonymous user verification" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/supabase.mjs", __DIR__)])
    data = Jason.decode!(raw)

    vars =
      ~w(SUPABASE_URL SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY VITE_SUPABASE_PUBLISHABLE_KEY)

    env = Map.take(System.get_env(), vars)
    old = Bond.get("external-auth")

    on_exit(fn ->
      Enum.each(vars, &System.delete_env/1)
      System.put_env(env)
      if old, do: ExternalAuth.set_provider(old), else: Bond.unbond("external-auth")
    end)

    Enum.each(vars, &System.delete_env/1)
    pid = start_supervised!({Supabase, []})
    ExternalAuth.set_provider({Supabase, pid})
    assert length(data["states"]) == 5

    for state <- data["states"] do
      Supabase.reset_supabase(pid)

      settings =
        Map.new(state["settings"], fn {k, v} ->
          {String.to_existing_atom(Macro.underscore(k)), v}
        end)

      Supabase.configure_supabase(pid, settings)
      assert Supabase.has_service_role?(pid) == state["has"]

      for op <- ["getAnonClient", "getServiceClient"] do
        f = Molecule.Provider.function(op)

        value =
          try do
            apply(Supabase, f, [pid]) === apply(Supabase, f, [pid])
          rescue
            e in ArgumentError -> e.message
          end

        assert value == state[op]
      end
    end

    assert length(data["rows"]) == 9

    for row <- data["rows"] do
      plug = fn c ->
        assert [
                 Plug.Conn.request_url(c),
                 c.method,
                 hd(Plug.Conn.get_req_header(c, "authorization")),
                 hd(Plug.Conn.get_req_header(c, "apikey"))
               ] == row["request"]

        send(self(), :called)
        c |> Plug.Conn.put_status(row["status"]) |> Req.Test.json(row["body"])
      end

      prev = Supabase.get_anon_client(pid)
      Supabase.configure_supabase(pid, anon_key: "anon", plug: plug)
      refute Supabase.get_anon_client(pid) == prev

      assert ExternalAuth.verify_user_token(row["token"]) |> Jason.encode!() |> Jason.decode!() ==
               row["value"]

      if row["request"], do: assert_received(:called), else: refute_received(:called)
    end

    Supabase.reset_supabase(pid)
    System.put_env("VITE_SUPABASE_URL", "https://fixture.invalid")
    System.put_env("VITE_SUPABASE_PUBLISHABLE_KEY", "fixture")
    assert %Supabase.Client{role: :anon, key: "fixture"} = Supabase.get_anon_client(pid)
  end
end
