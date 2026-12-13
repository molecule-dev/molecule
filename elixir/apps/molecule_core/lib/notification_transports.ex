defmodule Molecule.Notifications.HTTP do
  @moduledoc false
  def post(opts, kind, url, payload, headers \\ []) do
    request = [
      method: :post,
      url: url,
      headers: [{"content-type", "application/json"} | headers],
      body: payload,
      receive_timeout: opts[:timeout_ms] || 10000
    ]

    case Molecule.Services.request(opts, request) do
      {:ok, _} -> %{success: true}
      {:error, {:http, status}} -> %{success: false, error: "#{kind} returned HTTP #{status}"}
      {:error, :unavailable} -> %{success: false, error: "fetch failed"}
    end
  end
end

defmodule Molecule.Notifications.Slack do
  @behaviour Molecule.Notifications
  def name, do: "slack"
  @impl true
  def send(opts, notification) do
    url = opts[:webhook_url] || System.get_env("NOTIFICATIONS_SLACK_WEBHOOK_URL")

    if url in ["", nil] do
      %{success: false, error: "Slack webhook URL not configured."}
    else
      subject = notification[:subject] || notification["subject"]
      body = notification[:body] || notification["body"]

      Molecule.Notifications.HTTP.post(
        opts,
        "Slack",
        url,
        Jason.encode!(%{text: "*#{subject}*\n#{body}"})
      )
    end
  end
end

defmodule Molecule.Notifications.Webhook do
  @behaviour Molecule.Notifications
  def name, do: "webhook"
  @impl true
  def send(opts, notification) do
    url = opts[:url] || System.get_env("NOTIFICATIONS_WEBHOOK_URL")

    if url in ["", nil] do
      %{success: false, error: "Webhook URL not configured."}
    else
      now =
        Keyword.get_lazy(opts, :timestamp, fn ->
          DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
        end)

      fields =
        Map.new(notification, fn {k, v} -> {to_string(k), v} end) |> Map.put("timestamp", now)

      payload =
        for k <- ~w(subject body timestamp metadata), Map.has_key?(fields, k), do: {k, fields[k]}

      body = Jason.encode!(Jason.OrderedObject.new(payload))
      secret = opts[:secret] || System.get_env("NOTIFICATIONS_WEBHOOK_SECRET")

      headers =
        if secret in [nil, ""] do
          []
        else
          mac = :crypto.mac(:hmac, :sha256, secret, body) |> Base.encode16(case: :lower)
          [{"x-signature-256", "sha256=" <> mac}]
        end

      Molecule.Notifications.HTTP.post(opts, "Webhook", url, body, headers)
    end
  end
end
