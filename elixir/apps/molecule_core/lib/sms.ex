defmodule Molecule.Sms.Transport do
  @moduledoc "Common SMS credential validation and ordered bulk delivery."
  def credential(opts, key, env, provider, field) do
    value = opts[key] || System.get_env(env)

    if value in [nil, ""],
      do: raise(ArgumentError, "#{provider} #{field} is required. Set config.#{field} or #{env}.")

    value
  end

  def sender(opts, options, env) do
    from = options["from"] || opts[:default_from] || System.get_env(env)

    if from in [nil, ""],
      do:
        raise(
          ArgumentError,
          "SMS sender number is required. Set config.defaultFrom, #{env}, or options.from."
        )

    from
  end

  def bulk(module, opts, messages) do
    results =
      for m <- messages do
        to = m[:to] || m["to"]

        try do
          module.send(opts, to, m[:message] || m["message"], m[:options] || m["options"])
        rescue
          _ -> %{id: "", status: "failed", to: to}
        end
      end

    failed = Enum.count(results, &(&1.status == "failed"))

    %{
      results: results,
      total: length(results),
      successful: length(results) - failed,
      failed: failed
    }
  end

  def request(opts, args) do
    args =
      Molecule.Services.connection(
        [retry: false, redirect: false, receive_timeout: 30000] ++
          args ++ Keyword.take(opts, [:plug])
      )

    case Req.request(args) do
      {:ok, %{status: status, body: body}} when status in 200..299 -> body
      {:ok, %{status: code}} -> raise "SMS service returned HTTP #{code}."
      {:error, _} -> raise "SMS service request failed."
    end
  end
end

defmodule Molecule.Sms.Twilio do
  @behaviour Molecule.Sms
  alias Molecule.Sms.Transport

  defp credentials(opts) do
    sid = Transport.credential(opts, :account_sid, "TWILIO_ACCOUNT_SID", "Twilio", "accountSid")
    token = Transport.credential(opts, :auth_token, "TWILIO_AUTH_TOKEN", "Twilio", "authToken")

    {"https://api.twilio.com/2010-04-01/Accounts/" <>
       URI.encode(sid, &URI.char_unreserved?/1) <> "/Messages", {:basic, sid <> ":" <> token}}
  end

  defp normalize(status) when status in ~w(sending sent), do: "sent"
  defp normalize(status) when status in ~w(delivered read), do: "delivered"
  defp normalize(status) when status in ~w(failed undelivered canceled), do: "failed"
  defp normalize(_), do: "queued"
  defp at(%DateTime{} = dt), do: dt |> DateTime.truncate(:second) |> DateTime.to_iso8601()

  defp at(s) do
    {:ok, dt, _} = DateTime.from_iso8601(s)
    at(dt)
  end

  @impl true
  def send(opts, to, message, options) do
    {url, auth} = credentials(opts)
    from = Transport.sender(opts, options, "TWILIO_FROM_NUMBER")
    data = %{"To" => to, "From" => from, "Body" => message}

    data =
      if options["scheduledAt"] in [nil, ""],
        do: data,
        else:
          Map.merge(data, %{"SendAt" => at(options["scheduledAt"]), "ScheduleType" => "fixed"})

    data =
      if options["callbackUrl"] in [nil, ""],
        do: data,
        else: Map.put(data, "StatusCallback", options["callbackUrl"])

    r =
      Transport.request(opts,
        method: :post,
        url: url <> ".json",
        auth: auth,
        form: Map.to_list(data)
      )

    %{id: r["sid"], status: normalize(r["status"]), to: r["to"]}
  end

  @impl true
  def send_bulk(opts, messages), do: Transport.bulk(__MODULE__, opts, messages)
  @impl true
  def get_status(opts, id) do
    {url, auth} = credentials(opts)

    r =
      Transport.request(opts,
        method: :get,
        url: url <> "/" <> URI.encode(id, &URI.char_unreserved?/1) <> ".json",
        auth: auth
      )

    row = %{id: r["sid"], status: normalize(r["status"])}

    row =
      if row.status == "delivered" and is_binary(r["date_updated"]) do
        value =
          r["date_updated"]
          |> String.replace(~r/ [+-]0000$/, " GMT")
          |> Req.Utils.parse_http_date!()

        Map.put(row, :deliveredAt, Calendar.strftime(value, "%Y-%m-%dT%H:%M:%S.000Z"))
      else
        row
      end

    if r["error_message"] in [nil, ""], do: row, else: Map.put(row, :error, r["error_message"])
  end
end

defmodule Molecule.Sms.Vonage do
  @behaviour Molecule.Sms
  alias Molecule.Sms.Transport
  @impl true
  def send(opts, to, message, options) do
    key = Transport.credential(opts, :api_key, "VONAGE_API_KEY", "Vonage", "apiKey")
    secret = Transport.credential(opts, :api_secret, "VONAGE_API_SECRET", "Vonage", "apiSecret")
    from = Transport.sender(opts, options, "VONAGE_FROM_NUMBER")

    if options["scheduledAt"] not in [nil, ""],
      do:
        raise(
          ArgumentError,
          "Vonage SMS API does not support scheduled sending. Use a job scheduler to delay dispatch."
        )

    data = %{"to" => to, "from" => from, "text" => message}

    data =
      if options["callbackUrl"] in [nil, ""],
        do: data,
        else:
          Map.merge(data, %{"callback" => options["callbackUrl"], "status-report-req" => true})

    r =
      Transport.request(opts,
        method: :post,
        url: "https://rest.nexmo.com/sms/json",
        auth: {:basic, key <> ":" <> secret},
        json: data
      )

    msg = hd(r["messages"])
    error = msg["error-text"] || msg["errorText"]

    if msg["status"] != "0" and error not in [nil, ""],
      do: raise("Vonage rejected the SMS to #{to}: #{error}")

    %{
      id: msg["messageId"] || msg["message-id"] || "",
      to: msg["to"] || to,
      status: if(msg["status"] == "0", do: "queued", else: "failed")
    }
  end

  @impl true
  def send_bulk(opts, messages), do: Transport.bulk(__MODULE__, opts, messages)
  @impl true
  def get_status(_, _),
    do:
      raise(
        "Vonage SMS API does not support message status polling. Use the callbackUrl option to receive delivery receipts via webhook."
      )
end
