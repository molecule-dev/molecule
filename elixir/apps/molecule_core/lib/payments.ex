defmodule Molecule.Payments do
  @moduledoc "Subscription status and same-origin checkout and billing redirects."
  def default_plan_updated_path, do: "/plan-updated"
  def active_status?(status), do: status in ["active", "trialing"]

  def config_not_configured?(%{"errorKey" => "config.notConfigured", "statusCode" => code}),
    do: is_number(code)

  def config_not_configured?(%{errorKey: "config.notConfigured", statusCode: code}),
    do: is_number(code)

  def config_not_configured?(_), do: false

  defp env(config, key) do
    case config[key] do
      "" -> nil
      value -> value
    end
  end

  defp port(value) do
    case Float.parse(String.trim(value || "")) do
      {number, ""} when number != 0 -> number
      _ -> 4000
    end
  end

  def resolve_app_origin(config \\ System.get_env()) do
    configured = env(config, "APP_ORIGIN") || env(config, "ORIGIN")
    fallback = port(config["PORT"]) - 1000

    origin =
      configured ||
        "http://localhost:#{if fallback == trunc(fallback), do: trunc(fallback), else: fallback}"

    %{appOrigin: String.trim_trailing(origin, "/"), usingFallbackOrigin: is_nil(configured)}
  end

  defp path(nil), do: ""
  defp path("/" <> _ = p), do: p
  defp path(p), do: "/" <> p

  def resolve_checkout_redirect_urls(options, config \\ System.get_env()) do
    origin = resolve_app_origin(config)
    success = path(env(config, "PAYMENTS_PLAN_UPDATED_PATH") || default_plan_updated_path())
    cancel = path(env(config, "PAYMENTS_CHECKOUT_CANCEL_PATH"))
    provider = URI.encode(options.provider, fn c -> URI.char_unreserved?(c) or c in ~c"!'()*" end)
    token = options[:sessionIdToken]
    suffix = if token in [nil, ""], do: "", else: "&sessionId=" <> token

    Map.merge(origin, %{
      successUrl: origin.appOrigin <> success <> "?provider=" <> provider <> suffix,
      cancelUrl: origin.appOrigin <> cancel
    })
  end

  def resolve_billing_portal_return_url(requested \\ nil, config \\ System.get_env()) do
    safe =
      is_binary(requested) and String.starts_with?(requested, "/") and
        !String.starts_with?(requested, "//") and !String.contains?(requested, "\\")

    resolve_app_origin(config).appOrigin <>
      if(safe, do: requested, else: path(env(config, "PAYMENTS_BILLING_RETURN_PATH")))
  end
end
