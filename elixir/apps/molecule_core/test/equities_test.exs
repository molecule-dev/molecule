defmodule Molecule.EquityPricesTest do
  use ExUnit.Case, async: true
  alias Molecule.EquityPrices
  alias Molecule.EquityPrices.Transport.Error

  for {kind, mod, count} <- [
        {"alpha-vantage", EquityPrices.AlphaVantage, 26},
        {"iex", EquityPrices.IEX, 20},
        {"polygon", EquityPrices.Polygon, 21}
      ] do
    test "published #{kind} quotes, eight history ranges, fundamentals, search, exchanges, errors and key redaction" do
      check(unquote(kind), unquote(mod), unquote(count))
    end
  end

  defp check(kind, mod, count) do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/equities.mjs", __DIR__), kind])
    ref = Jason.decode!(raw)
    assert length(ref["rows"]) == count
    assert mod.name() == kind
    assert mod.sanitize_url(ref["url"]) == ref["sanitized"]
    refute ref["sanitized"] =~ "fixture"
    owner = self()

    for row <- ref["rows"] do
      plug = fn conn ->
        send(owner, {:request, conn.request_path, URI.decode_query(conn.query_string)})

        match =
          Enum.find(row["requests"], &(&1["path"] == conn.request_path)) || hd(row["requests"])

        conn
        |> Plug.Conn.put_resp_header("retry-after", "3.5")
        |> Plug.Conn.put_status(match["status"])
        |> Req.Test.json(match["body"])
      end

      opts = [
        base_url: "http://localhost",
        api_key: if(row["missing"], do: "", else: "fixture"),
        plug: plug
      ]

      perform = fn ->
        apply(mod, String.to_existing_atom(Macro.underscore(row["op"])), [opts | row["args"]])
      end

      if err = row["error"] do
        e = assert_raise Error, err["message"], perform
        assert e.code == err["code"]
        assert e.retry_after_seconds == err["retryAfterSeconds"]
        refute e.message =~ "fixture"
      else
        assert perform.() == row["value"]
      end

      for req <- row["requests"] do
        path = req["path"]
        assert_received {:request, ^path, params}
        assert params == req["query"]
      end

      refute_received {:request, _, _}
    end
  end

  if System.get_env("ALPHA_VANTAGE_API_KEY") not in [nil, ""] do
    @tag :vendor
    test "live Alpha Vantage returns a positive USD closing price for IBM" do
      quote =
        EquityPrices.AlphaVantage.get_quote([base_url: "https://www.alphavantage.co"], "IBM")

      assert quote["symbol"] == "IBM"
      assert quote["currency"] == "USD"
      assert is_number(quote["price"]) and quote["price"] > 0
      assert {:ok, _, 0} = DateTime.from_iso8601(quote["ts"])
    end
  end
end
