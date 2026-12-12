defmodule Molecule.Push.Hosted do
  @moduledoc "Hosted Web Push with a shared VAPID public key per supervised provider."
  use GenServer
  @behaviour Molecule.Push
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  alias Molecule.Push

  defmodule Error do
    defexception [:message, :status_code, :headers, :body]
  end

  def name, do: "molecule"
  def limits, do: %{maxPayloadChars: 3072, maxKeyChars: 512, maxEndpointChars: 2048}
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts),
    do:
      {:ok, %{opts: Keyword.put_new(opts, :timeout_ms, 15000), key: nil, waiting: [], task: nil}}

  @impl true
  def configure(_, _), do: :ok
  @impl true
  def generate_vapid_keys(_),
    do:
      Hosted.invalid(
        "generateVapidKeys() is a self-hosted concern: the hosted service signs sends with molecule.dev's VAPID identity. Use @molecule/api-push-notifications-web-push to serve your own keys."
      )

  @impl true
  def get_public_key(pid), do: GenServer.call(pid, :key)
  @impl true
  def fetch_public_key(pid) do
    case GenServer.call(pid, :fetch, :infinity) do
      {:ok, key} -> key
      {:error, e} -> raise e
    end
  end

  @impl true
  def handle_call(:key, _, state), do: {:reply, state.key, state}
  def handle_call(:opts, _, state), do: {:reply, state.opts, state}
  def handle_call(:fetch, _, %{key: k} = state) when is_binary(k), do: {:reply, {:ok, k}, state}

  def handle_call(:fetch, from, state) do
    task =
      state.task ||
        Task.Supervisor.async_nolink(Molecule.Push.Tasks, fn ->
          try do
            {:ok, post(state.opts, "vapid-key", %{})["publicKey"]}
          rescue
            e -> {:error, e}
          end
        end)

    {:noreply, %{state | waiting: [from | state.waiting], task: task}}
  end

  @impl true
  def handle_info({ref, result}, %{task: %{ref: ref}} = state) do
    Process.demonitor(ref, [:flush])
    for from <- state.waiting, do: GenServer.reply(from, result)

    key =
      case result do
        {:ok, value} -> value
        _ -> nil
      end

    {:noreply, %{state | waiting: [], task: nil, key: key}}
  end

  def handle_info({:DOWN, ref, :process, _, _}, state),
    do: handle_info({ref, {:error, RuntimeError.exception("VAPID key request failed")}}, state)

  defp post(opts, path, data),
    do: Hosted.post(opts, "push/" <> path, data, Hosted.hints("push-notifications"))

  defp large(message), do: AI.fail(413, "hostedServices.error.inputTooLarge", message)

  defp validate(subscription, payload) do
    endpoint = Push.field(subscription, :endpoint)

    unless is_binary(endpoint) and endpoint != "",
      do:
        Hosted.invalid(
          ~s|The subscription needs an "endpoint" URL string (from pushManager.subscribe()).|
        )

    n = AI.units(endpoint)
    if n > 2048, do: large("The subscription endpoint is #{n} characters; the limit is 2048.")
    keys = Push.field(subscription, :keys)
    values = [Push.field(keys, :p256dh), Push.field(keys, :auth)]

    unless Enum.all?(values, &(is_binary(&1) and &1 != "")),
      do:
        Hosted.invalid(
          ~s|The subscription needs "keys.p256dh" and "keys.auth" (the base64url values pushManager.subscribe() returned).|
        )

    if Enum.any?(values, &(AI.units(&1) > 512)),
      do: large("The subscription keys are too long; the limit is 512 characters each.")

    title = Push.field(payload, :title)

    unless is_binary(title) and title != "",
      do: Hosted.invalid(~s(The payload needs a non-empty "title" string.))

    n = AI.units(Jason.encode!(payload))

    if n > 3072,
      do:
        large(
          "The payload is #{n} characters serialized; the limit is 3072 (the Web Push protocol caps the encrypted payload at 4096 bytes)."
        )
  end

  @impl true
  def send(pid, sub, payload, options) do
    validate(sub, payload)
    data = %{"subscription" => sub, "payload" => payload}
    data = if options, do: Map.put(data, "options", options), else: data
    r = post(GenServer.call(pid, :opts), "send", data)
    code = r["statusCode"]

    unless code in 200..299 do
      suffix = if code in [404, 410], do: ": the subscription is gone; delete it.", else: "."

      raise Error,
        message: "The push service answered #{code}" <> suffix,
        status_code: code,
        headers: r["headers"] || %{},
        body: r["body"] || ""
    end

    r
  end

  @impl true
  def send_many(pid, subs, payload, options) do
    Task.Supervisor.async_stream_nolink(
      Molecule.Push.Tasks,
      subs || [],
      fn sub ->
        try do
          %{subscription: sub, result: send(pid, sub, payload, options)}
        rescue
          e -> %{subscription: sub, error: e}
        end
      end,
      timeout: :infinity
    )
    |> Enum.map(fn {:ok, row} -> row end)
  end
end
