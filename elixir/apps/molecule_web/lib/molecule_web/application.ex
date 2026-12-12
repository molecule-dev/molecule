defmodule MoleculeWeb.Application do
  use Application

  @impl true
  def start(_type, _args) do
    Supervisor.start_link(
      [
        MoleculeWeb.Limits,
        {Registry, keys: :duplicate, name: MoleculeWeb.Rooms},
        {Phoenix.PubSub, name: MoleculeWeb.PubSub},
        MoleculeWeb.Endpoint
      ],
      strategy: :one_for_one,
      name: MoleculeWeb.Supervisor
    )
  end
end
