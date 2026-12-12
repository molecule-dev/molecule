defmodule MoleculeCore.Application do
  use Application

  @impl true
  def start(_type, _args) do
    Supervisor.start_link([Molecule.Bond], strategy: :one_for_one, name: MoleculeCore.Supervisor)
  end
end
