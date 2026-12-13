defmodule MoleculeCore.Application do
  use Application

  @impl true
  def start(_type, _args) do
    providers = Application.get_env(:molecule_core, :providers, [])

    children =
      Enum.map(providers, fn {type, module, opts} ->
        Supervisor.child_spec({module, opts}, id: type)
      end)

    db =
      case Application.get_env(:molecule_core, :database) do
        {repo, _} -> [{"database", repo, [name: repo]}]
        nil -> []
      end

    singletons =
      Application.get_env(:molecule_core, :bonds, []) ++
        [
          {"password", Application.get_env(:molecule_core, :password, Molecule.Password.Bcrypt)},
          {"jwt", jwt_provider(Application.get_env(:molecule_core, :jwt, ["RS256", nil, nil]))}
        ]

    singletons =
      case db do
        [{_, repo, _}] ->
          if List.keymember?(singletons, "datastore", 0),
            do: singletons,
            else: [{"datastore", {Molecule.Database.SQLStore, repo}} | singletons]

        _ ->
          singletons
      end

    registry =
      {Molecule.Bond,
       providers: db ++ providers,
       singletons: singletons,
       named: Application.get_env(:molecule_core, :named, [])}

    result =
      Supervisor.start_link(
        Molecule.Database.children() ++
          [{Finch, name: Molecule.ProxyAgent.Pools}, Molecule.ProxyAgent] ++
          children ++
          [
            registry,
            {Registry, keys: :duplicate, name: Molecule.Devices.Sockets},
            Supervisor.child_spec(
              {Molecule.I18n.Simple, [name: Molecule.I18n.Default, core: true]},
              id: Molecule.I18n.Default
            ),
            {DynamicSupervisor, strategy: :one_for_one, name: Molecule.Cache.Defaults},
            {Task.Supervisor, name: Molecule.Database.Connections},
            {Task.Supervisor, name: Molecule.Uptime.Tasks},
            {Task.Supervisor, name: Molecule.Webhook.Tasks},
            {Task.Supervisor, name: Molecule.Push.Tasks},
            {Registry, keys: :unique, name: Molecule.Secrets.Doppler.Registry},
            {DynamicSupervisor,
             strategy: :one_for_one, name: Molecule.Secrets.Doppler.Supervisor},
            Molecule.Devices,
            Molecule.Streak,
            Molecule.Realtime,
            Molecule.EmailTemplates,
            Molecule.Entitlements,
            %{
              id: Molecule.RealtimeRooms,
              start: {Agent, :start_link, [fn -> nil end, [name: Molecule.RealtimeRooms]]}
            },
            {Molecule.Secrets, packages: Application.get_env(:molecule_core, :packages, [])},
            {Task.Supervisor, name: Molecule.InstanceLeadership.Tasks},
            {Task.Supervisor, name: Molecule.Analytics.Tasks},
            Molecule.Analytics,
            Molecule.Logger.Loglevel,
            Molecule.Lifecycle
          ],
        strategy: :one_for_one,
        name: MoleculeCore.Supervisor
      )

    for type <- ["cache", "uploads", "analytics", "queue"],
        match?({:ok, _}, result),
        {module, server} <- [Molecule.Bond.get(type)],
        Code.ensure_loaded?(module) and function_exported?(module, :register_lifecycle, 1) do
      module.register_lifecycle(server)
    end

    result
  end

  defp jwt_provider({module, _} = provider) when is_atom(module), do: provider
  defp jwt_provider(args) when is_list(args), do: apply(Molecule.Session, :keys, args)
end
