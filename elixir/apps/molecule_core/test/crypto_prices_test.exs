defmodule Molecule.CryptoPricesTest do
  use ExUnit.Case
  alias Molecule.CryptoPrices.{CoinGecko, CoinMarketCap, Transport}

  for {kind, provider, header} <- [
        {"coingecko", CoinGecko, "x-cg-pro-api-key"},
        {"coinmarketcap", CoinMarketCap, "x-cmc_pro_api_key"}
      ] do
    test "published #{kind} market listings, quotes, history, stats, identifiers and rate limits" do
      check(unquote(kind), unquote(provider), unquote(header))
    end
  end

  defp check(kind, mod, header) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/crypto-prices.mjs", __DIR__), kind])

    rows = Jason.decode!(raw)
    assert length(rows) == 19

    for row <- rows do
      plug = fn conn ->
        assert [
                 Plug.Conn.request_url(conn),
                 hd(Plug.Conn.get_req_header(conn, "accept")),
                 List.first(Plug.Conn.get_req_header(conn, header))
               ] == row["request"]

        send(self(), :called)

        conn
        |> Plug.Conn.put_resp_header("retry-after", "3.8")
        |> Plug.Conn.send_resp(row["status"], Jason.encode!(row["body"]))
      end

      opts = [api_key: row["apiKey"], now_ms: 1_780_000_000_123, plug: plug]

      actual =
        try do
          {:ok,
           apply(mod, row["op"] |> Macro.underscore() |> String.to_existing_atom(), [
             opts | row["args"]
           ])}
        rescue
          e in Transport.Error -> {:error, [e.message, e.status, e.code, e.retry_after_seconds]}
          e in RuntimeError -> {:error, [e.message, nil, nil, nil]}
        end

      expected = if row["error"], do: {:error, row["error"]}, else: {:ok, row["value"]}
      assert actual == expected
      assert_received :called
      refute_received :called
    end
  end
end
