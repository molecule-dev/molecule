defmodule Molecule.Wearable do
  @moduledoc "Named wearable providers in registration order."
  alias Molecule.Bond
  @callback get_daily_activity(term(), String.t(), term()) :: map()
  @callback get_daily_sleep(term(), String.t(), term()) :: [map()]
  @callback get_daily_heart_rate(term(), String.t(), term()) :: map()
  @callback get_weight(term(), String.t(), term()) :: [map()]
  @callback connect(term(), String.t(), String.t()) :: map()
  @callback refresh_connection(term(), String.t()) :: map()
  @callback disconnect(term(), String.t()) :: term()
  def set_provider(name, provider), do: Bond.bond("wearable", name, provider)
  def get_optional_provider(name), do: Bond.get("wearable", name)
  def has_provider?(name), do: Bond.bonded?("wearable", name)
  def list_providers, do: Enum.map(Bond.entries("wearable"), &elem(&1, 0))

  def get_provider(name),
    do:
      get_optional_provider(name) ||
        raise(
          ArgumentError,
          "Wearable provider '#{name}' not configured. Call setProvider('#{name}', provider) first."
        )
end

defmodule Molecule.Notifications do
  @moduledoc "Dispatch concurrently and return one delivery result for each registered channel."
  alias Molecule.Bond
  @callback send(term(), map()) :: map()
  def set_provider(name, provider), do: Bond.bond("notifications", name, provider)
  def get_provider(name), do: Bond.get("notifications", name)
  def all, do: Bond.get_all("notifications")
  def has_provider?, do: map_size(all()) > 0

  def notify_all(notification) do
    entries = Bond.entries("notifications")
    logger = Bond.get_logger()

    if entries == [],
      do: logger.warn.("No notification providers configured. Notification not sent.")

    timestamp = DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()

    entries
    |> Task.async_stream(
      fn {_name, {module, opts}} ->
        try do
          {:result, module.send(opts, notification)}
        rescue
          e -> {:error, Exception.message(e)}
        catch
          _, reason -> {:error, inspect(reason)}
        end
      end,
      ordered: true,
      timeout: :infinity
    )
    |> Enum.zip(entries)
    |> Enum.map(fn {{:ok, outcome}, {name, _}} ->
      result =
        case outcome do
          {:result, result} ->
            unless result[:success] || result["success"],
              do:
                logger.warn.(
                  "Notification channel '#{name}' failed: #{result[:error] || result["error"]}"
                )

            result

          {:error, reason} ->
            logger.error.("Notification channel '#{name}' threw: #{reason}")
            %{success: false, error: reason}
        end

      result |> Map.drop(["channel", "sentAt"]) |> Map.merge(%{channel: name, sentAt: timestamp})
    end)
  end
end

defmodule Molecule.InstanceLeadership do
  @moduledoc "Application leadership with a safe follower state before registration."
  alias Molecule.Bond
  @callback is_leader(term()) :: boolean()
  @callback state(term()) :: String.t()
  @callback acquire(term(), map()) :: term()
  @callback release(term()) :: term()
  def set_provider(provider), do: Bond.bond("instance-leadership", provider)
  def has_provider?, do: Bond.bonded?("instance-leadership")

  def get_provider,
    do:
      Bond.get("instance-leadership") ||
        raise(
          ArgumentError,
          "No instance-leadership provider set. Bond one (e.g. @molecule/api-instance-leadership-postgresql) at startup."
        )

  def leader?, do: has_provider?() and invoke(:is_leader, [])
  def leadership_state, do: if(has_provider?(), do: invoke(:state, []), else: "follower")

  def acquire_leadership(options) do
    invoke(:acquire, [options])
    :ok
  end

  def release_leadership do
    if has_provider?(), do: invoke(:release, [])
    :ok
  end

  defp invoke(op, args) do
    {mod, opts} = get_provider()
    apply(mod, op, [opts | args])
  end
end

defmodule Molecule.EmailsInbound do
  @moduledoc "Inbound mail authentication, parsing and optional provider replies."
  alias Molecule.Bond
  @callback parse_webhook_payload(term(), map(), term()) :: map()
  @callback verify_signature(term(), map(), binary()) :: boolean()
  @callback supports_reply(term()) :: boolean()
  @callback reply_to(term(), map(), map()) :: map()
  @optional_callbacks reply_to: 3
  def expect, do: Bond.expect("emails-inbound")
  def set_provider(provider), do: Bond.bond("emails-inbound", provider)
  def has_provider?, do: Bond.bonded?("emails-inbound")

  def get_provider,
    do:
      Bond.get("emails-inbound") ||
        raise(
          ArgumentError,
          "Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider)."
        )

  def parse_webhook_payload(headers, body) do
    {m, opts} = get_provider()
    m.parse_webhook_payload(opts, headers, body)
  end

  def verify_signature(headers, body) do
    {m, opts} = get_provider()
    m.verify_signature(opts, headers, body)
  end

  def supports_reply?, do: supports?(get_provider())

  defp supports?({m, opts}),
    do: Code.ensure_loaded?(m) and function_exported?(m, :reply_to, 3) and m.supports_reply(opts)

  def reply_to(email, reply) do
    {m, opts} = provider = get_provider()

    unless supports?(provider),
      do:
        raise(
          ArgumentError,
          "Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead."
        )

    m.reply_to(opts, email, reply)
  end
end
