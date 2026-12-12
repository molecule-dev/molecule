defmodule Molecule.LivePricesTest do
  use ExUnit.Case
  @moduletag :vendor
  alias Molecule.{Bond, FxRates, CryptoPrices}

  test "live CoinMarketCap reads a public BTC listing" do
    opts = [
      api_key: System.fetch_env!("COINMARKETCAP_API_KEY"),
      base_url: "https://pro-api.coinmarketcap.com/v1"
    ]

    assert %{"id" => "1", "price" => n} = CryptoPrices.CoinMarketCap.get_price(opts, "1", "usd")
    assert is_number(n) and n > 0
  end

  test "live Open Exchange Rates reads EUR against the USD pivot" do
    old = Bond.get("cache")
    Bond.unbond("cache")
    on_exit(fn -> if old, do: Bond.bond("cache", old) end)

    opts = [
      app_id: System.fetch_env!("OPENEXCHANGE_APP_ID"),
      base_url: "https://openexchangerates.org/api"
    ]

    pid = start_supervised!({FxRates.OpenExchange, opts})

    assert %{"rates" => %{"EUR" => eur, "USD" => 1}, "pivot" => "USD"} =
             FxRates.OpenExchange.get_daily_rates(pid, nil)

    assert is_number(eur) and eur > 0
  end
end
