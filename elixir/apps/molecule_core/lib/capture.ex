defmodule Molecule.Capture do
  @moduledoc "Opt-in interception or forwarding, with one activity record per delivery."
  alias Molecule.{Activity, Analytics}
  def now, do: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
  def invoke({mod, config}, op, args), do: apply(mod, op, [config | args])

  def dispatch(real, op, args, event, fallback) do
    id = Ecto.UUID.generate()
    record = Map.put(event, :id, id)

    result =
      if real do
        try do
          invoke(real, op, args)
        rescue
          e ->
            failure(record, Exception.message(e))
            reraise e, __STACKTRACE__
        end
      else
        fallback.("captured-" <> id)
      end

    case result do
      {:error, reason} ->
        failure(record, inspect(reason))

      {:ok, value} ->
        save(record, if(real, do: "sent", else: "captured"), value)

      value ->
        status =
          cond do
            is_nil(real) -> "captured"
            record.type == "sms" and (value[:status] || value["status"]) == "failed" -> "failed"
            true -> "sent"
          end

        save(record, status, value)
    end

    result
  end

  defp failure(%{type: "email"} = record, _) do
    report("send", "EmailDeliveryError")
    save(record, "failed", %{error: "Email delivery failed"})
  end

  defp failure(record, message), do: save(record, "failed", %{error: message})

  defp report(operation, name),
    do:
      Analytics.track_bond_failure(%{
        bond: "emails-capture",
        operation: operation,
        error: %{name: name}
      })

  defp save(record, status, result) do
    event = Map.merge(record, %{status: status, result: result, timestamp: now()})

    if event.type == "email" do
      if sink = Activity.get_sink(), do: invoke(sink, :record, [event])
    else
      Activity.record(event)
    end
  rescue
    _ -> if record.type == "email", do: report("record", "ActivitySinkError")
  end
end

defmodule Molecule.Email.Capture do
  @behaviour Molecule.Email
  @impl true
  def deliver(opts, message) do
    accepted =
      for addr <- List.wrap(message.to),
          do: if(is_binary(addr), do: addr, else: addr[:address] || addr["address"])

    event = %{
      type: "email",
      recipient: List.first(accepted),
      summary: message.subject,
      payload: message
    }

    Molecule.Capture.dispatch(opts[:real], :deliver, [message], event, fn id ->
      {:ok, %{accepted: accepted, rejected: [], messageId: id}}
    end)
  end
end

defmodule Molecule.Sms.Capture do
  @behaviour Molecule.Sms
  alias Molecule.Capture
  @impl true
  def send(opts, to, message, options) do
    data = %{to: to, message: message}
    payload = if is_nil(options), do: data, else: Map.put(data, :options, options)
    event = %{type: "sms", recipient: to, summary: message, payload: payload}

    Capture.dispatch(opts[:real], :send, [to, message, options], event, fn id ->
      %{id: id, status: "sent", to: to}
    end)
  end

  @impl true
  def send_bulk(opts, messages) do
    results =
      for m <- messages do
        to = m[:to] || m["to"]

        try do
          send(opts, to, m[:message] || m["message"], m[:options] || m["options"])
        rescue
          _ -> %{id: "", status: "failed", to: to}
        end
      end

    failed = Enum.count(results, &((&1[:status] || &1["status"]) == "failed"))

    %{
      results: results,
      total: length(results),
      successful: length(results) - failed,
      failed: failed
    }
  end

  @impl true
  def get_status(opts, id),
    do:
      if(opts[:real],
        do: Capture.invoke(opts[:real], :get_status, [id]),
        else: %{id: id, status: "sent"}
      )
end

defmodule Molecule.Channel.Capture do
  @behaviour Molecule.Channel
  alias Molecule.Capture
  def name(opts), do: if(opts[:real], do: Capture.invoke(opts[:real], :name, []), else: "capture")
  @impl true
  def send_message(opts, to, message) do
    event = %{
      type: "channel",
      recipient: to,
      summary: message[:text] || message["text"],
      payload: %{to: to, message: message}
    }

    Capture.dispatch(opts[:real], :send_message, [to, message], event, fn id ->
      %{messageId: id, deliveredAt: Capture.now()}
    end)
  end

  @impl true
  def verify_webhook_signature(opts, headers, body),
    do:
      if(opts[:real],
        do: Capture.invoke(opts[:real], :verify_webhook_signature, [headers, body]),
        else: false
      )

  @impl true
  def parse_inbound(opts, payload),
    do:
      if(opts[:real],
        do: Capture.invoke(opts[:real], :parse_inbound, [payload]),
        else: %{from: "", channel: name(opts), payload: payload, receivedAt: Capture.now()}
      )

  @impl true
  def list_supported_features(opts),
    do:
      if(opts[:real],
        do: Capture.invoke(opts[:real], :list_supported_features, []),
        else: %{
          text: true,
          buttons: true,
          attachments: true,
          threads: true,
          signedWebhooks: false
        }
      )
end

defmodule Molecule.Activity.Capture do
  @moduledoc "Attach HTTP activity recording to existing providers, optionally forwarding to them."
  alias Molecule.{Activity, Bond}

  @providers [
    {"email", Molecule.Email.Capture},
    {"sms", Molecule.Sms.Capture},
    {"push-notifications", Molecule.Push.Capture},
    {"webhook", Molecule.Webhook.Capture},
    {"channel", Molecule.Channel.Capture}
  ]
  def setup_activity_capture do
    if System.get_env("MOLECULE_ACTIVITY_URL") not in [nil, ""] do
      Activity.set_sink({Activity.HTTP, []})
      tee = System.get_env("MOLECULE_ACTIVITY_MODE") == "tee"

      for {category, module} <- @providers, real = Bond.get(category) do
        Bond.bond(category, {module, if(tee, do: [real: real], else: [])})
      end
    end

    :ok
  end
end
