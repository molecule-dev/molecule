defmodule Molecule.ExternalAuth.Supabase do
  @moduledoc "Server-side Supabase Auth verification without session storage or automatic renewal."
  use Agent
  @behaviour Molecule.ExternalAuth
  defmodule Client do
    @derive {Inspect, only: [:role]}
    defstruct [:url, :key, :role, :id, :plug]
  end

  def start_link(opts),
    do:
      Agent.start_link(
        fn -> %{settings: Map.new(opts), clients: %{}} end,
        Keyword.take(opts, [:name])
      )

  def name, do: "supabase"

  def configure_supabase(pid, opts),
    do:
      Agent.update(pid, fn state ->
        %{settings: Map.merge(state.settings, Map.new(opts)), clients: %{}}
      end)

  def reset_supabase(pid), do: Agent.update(pid, fn _ -> %{settings: %{}, clients: %{}} end)

  defp resolve(s),
    do: %{
      url: s[:url] || System.get_env("SUPABASE_URL") || System.get_env("VITE_SUPABASE_URL"),
      anon:
        s[:anon_key] || System.get_env("SUPABASE_ANON_KEY") ||
          System.get_env("VITE_SUPABASE_ANON_KEY") ||
          System.get_env("VITE_SUPABASE_PUBLISHABLE_KEY"),
      service: s[:service_role_key] || System.get_env("SUPABASE_SERVICE_ROLE_KEY"),
      plug: s[:plug]
    }

  def has_service_role?(pid),
    do: Agent.get(pid, fn s -> resolve(s.settings).service not in [nil, ""] end)

  def get_anon_client(pid), do: client(pid, :anon)
  def get_service_client(pid), do: client(pid, :service)

  defp client(pid, role) do
    value =
      Agent.get_and_update(pid, fn state ->
        if cached = state.clients[role] do
          {cached, state}
        else
          env = resolve(state.settings)

          case create(env, role) do
            %Client{} = v -> {v, put_in(state, [:clients, role], v)}
            msg -> {msg, state}
          end
        end
      end)

    if is_binary(value), do: raise(ArgumentError, value), else: value
  end

  defp create(env, role) do
    missing =
      for {key, label} <- [
            url: "SUPABASE_URL (or VITE_SUPABASE_URL)",
            anon: "SUPABASE_ANON_KEY (or VITE_SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY)"
          ],
          env[key] in [nil, ""],
          do: label

    cond do
      role == :service and env.service in [nil, ""] ->
        "SUPABASE_SERVICE_ROLE_KEY is not connected. Ask the user to add it in the Environment panel — never assume it exists."

      role == :service and env.url in [nil, ""] ->
        "@molecule/api-supabase is not configured: missing SUPABASE_URL (or VITE_SUPABASE_URL). Set the env var in the Environment panel or call configureSupabase({ url })."

      role == :anon and missing != [] ->
        "@molecule/api-supabase is not configured: missing #{Enum.join(missing, " and ")}. Set the env var(s) in the Environment panel or call configureSupabase({ url, anonKey })."

      true ->
        case URI.new(env.url) do
          {:ok, %URI{host: h, scheme: scheme, userinfo: nil, query: nil, fragment: nil}}
          when h not in [nil, ""] and scheme in ["https", "http"] ->
            %Client{
              url: String.trim_trailing(env.url, "/"),
              key: env[role],
              role: role,
              id: make_ref(),
              plug: env.plug
            }

          _ ->
            "Invalid supabaseUrl: Must be a valid HTTP or HTTPS URL."
        end
    end
  end

  @impl true
  def verify_user_token(_, token) when token in [nil, ""], do: nil

  def verify_user_token(pid, token) do
    client = get_anon_client(pid)
    opts = if client.plug, do: [plug: client.plug], else: []

    case Molecule.Services.request(opts,
           url: client.url <> "/auth/v1/user",
           auth: {:bearer, token},
           headers: [{"apikey", client.key}]
         ) do
      {:ok, %{"id" => id} = user} when is_binary(id) and id != "" ->
        if is_binary(user["email"]), do: %{userId: id, email: user["email"]}, else: %{userId: id}

      _ ->
        nil
    end
  end
end
