defmodule Molecule.PaymentsTest do
  use ExUnit.Case, async: true
  alias Molecule.Payments
  defp json(v), do: Jason.decode!(Jason.encode!(v))

  test "published billing return guards, checkout encoding and status contracts" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/payments.mjs", __DIR__)])
    n = Jason.decode!(raw)
    assert Payments.default_plan_updated_path() == n["path"]
    for [value, active] <- n["active"], do: assert(Payments.active_status?(value) == active)

    for [value, tagged] <- n["errors"],
        do: assert(Payments.config_not_configured?(value) == tagged)

    for [env, origin, checkouts, portal] <- n["origins"] do
      assert json(Payments.resolve_app_origin(env)) == origin

      for [provider, token, urls] <- checkouts,
          do:
            assert(
              json(
                Payments.resolve_checkout_redirect_urls(
                  %{provider: provider, sessionIdToken: token},
                  env
                )
              ) == urls
            )

      for [path, url] <- portal,
          do: assert(Payments.resolve_billing_portal_return_url(path, env) == url)
    end
  end
end
