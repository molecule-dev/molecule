defmodule MoleculeWeb.Application do
  use Application
  alias Molecule.Lifecycle

  @impl true
  def start(_type, _args) do
    Supervisor.start_link(
      [
        %{id: MoleculeWeb.Lifecycle, start: {__MODULE__, :start_lifecycle, []}},
        %{
          id: MoleculeWeb.UploadParsers,
          start: {Agent, :start_link, [fn -> %{} end, [name: MoleculeWeb.UploadParsers]]}
        },
        %{id: MoleculeWeb.Limits, start: {__MODULE__, :start_limits, []}},
        {MoleculeWeb.WS, name: MoleculeWeb.WS, default: true},
        {Phoenix.PubSub, name: MoleculeWeb.PubSub},
        MoleculeWeb.Endpoint
      ],
      strategy: :one_for_one,
      name: MoleculeWeb.Supervisor
    )
  end

  @doc false
  def start_limits do
    alias Molecule.RateLimit

    if Molecule.Bond.get("rate-limit") in [nil, {RateLimit.Memory, MoleculeWeb.Limits}] do
      with {:ok, pid} <- RateLimit.Memory.start_link(name: MoleculeWeb.Limits) do
        RateLimit.set_provider({RateLimit.Memory, MoleculeWeb.Limits})
        {:ok, pid}
      end
    else
      :ignore
    end
  end

  @doc false
  def start_lifecycle do
    with {:ok, pid} <- Lifecycle.OTP.start_link(name: MoleculeWeb.Lifecycle) do
      if Molecule.Bond.get("process-lifecycle") in [nil, {Lifecycle.OTP, MoleculeWeb.Lifecycle}] do
        Lifecycle.set_provider(Lifecycle.OTP, MoleculeWeb.Lifecycle)
      end

      Lifecycle.mark_ready()
      {:ok, pid}
    end
  end

  @impl true
  def prep_stop(state) do
    Lifecycle.start_draining("shutdown")
    Lifecycle.run_drain_hooks("shutdown")
    Lifecycle.wait_for_requests_to_drain(5000)
    Lifecycle.run_shutdown_hooks("shutdown")
    state
  end
end
