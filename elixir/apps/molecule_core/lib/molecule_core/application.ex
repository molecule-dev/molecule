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

    registry =
      {Molecule.Bond,
       providers: db ++ providers,
       singletons: singletons,
       named: Application.get_env(:molecule_core, :named, [])}

    Supervisor.start_link(
      Molecule.Database.children() ++
        children ++
        [
          registry,
          Molecule.Realtime,
          Molecule.EmailTemplates,
          Molecule.Entitlements,
          %{
            id: Molecule.RealtimeRooms,
            start: {Agent, :start_link, [fn -> nil end, [name: Molecule.RealtimeRooms]]}
          },
          {Molecule.Secrets, packages: Application.get_env(:molecule_core, :packages, [])},
          {Task.Supervisor, name: Molecule.Analytics.Tasks},
          Molecule.Analytics,
          Molecule.Logger.Loglevel,
          Molecule.Lifecycle
        ],
      strategy: :one_for_one,
      name: MoleculeCore.Supervisor
    )
  end

  defp jwt_provider({module, _} = provider) when is_atom(module), do: provider
  defp jwt_provider(args) when is_list(args), do: apply(Molecule.Session, :keys, args)
end
