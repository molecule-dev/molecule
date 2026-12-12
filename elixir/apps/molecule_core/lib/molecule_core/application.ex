defmodule MoleculeCore.Application do
  use Application

  @impl true
  def start(_type, _args) do
    providers = Application.get_env(:molecule_core, :providers, [])

    children =
      Enum.map(providers, fn {type, module, opts} ->
        Supervisor.child_spec({module, opts}, id: type)
      end)

    registry = {Molecule.Bond, providers: providers}

    Supervisor.start_link(children ++ [registry],
      strategy: :one_for_one,
      name: MoleculeCore.Supervisor
    )
  end
end
