# frozen_string_literal: true

require_relative 'equity'

module Molecule
  module Providers
    module Markets
      # Polygon.io trade, adjusted aggregate and financial statement projections.
      class Polygon < Equity
        NAME = 'Polygon'
        LABEL = 'Polygon.io'
        PARAM = 'apiKey'
        ENV_KEY = 'POLYGON_API_KEY'
        URL = 'https://api.polygon.io'
        RANGES = { '1d' => ['5/minute', 1, 80], '5d' => ['30/minute', 5, 80], '1m' => ['1/day', 31, 22],
                   '3m' => ['1/day', 92, 66], '6m' => ['1/day', 183, 132], '1y' => ['1/day', 366, 264],
                   '5y' => ['1/week', 1825, 264], 'max' => ['1/month', 18_250, 9_007_199_254_740_991] }.freeze

        def get_quote(symbol)
          data = query("v2/last/trade/#{encode(symbol)}")
          row = data['results']
          price = numeric(row&.dig('p'))
          raise Error, "Polygon.io returned no quote for symbol #{symbol}" unless price

          ts = timestamp(numeric(row['t'])&.div(1_000_000))
          raise Error, 'Polygon returned an invalid quote timestamp.' unless ts

          { symbol: present(data['ticker']) || symbol, price:, currency: 'USD', ts: }
        end

        def get_historical(symbol, range)
          period, days, count = RANGES.fetch(range)
          today = @clock.call.getutc.to_date
          path = "v2/aggs/ticker/#{encode(symbol)}/range/#{period}/#{today - days}/#{today}"
          rows = query(path, adjusted: true, sort: 'asc', limit: 5000)['results']
          bars(rows, count)
        end

        def bars(rows, count)
          return [] unless rows.is_a?(Array)

          rows.last([rows.size, count].min).filter_map { |row| bar(row) }.sort_by { |row| row[:ts] }
        end

        def search_symbol(search)
          data = query('v3/reference/tickers', search:, active: true, market: 'stocks', limit: 10)
          matches(data['results'], 'ticker', 'name', 'primary_exchange', 'currency_name').each do |row|
            row[:currency] = row[:currency].upcase if row[:currency]
          end
        end

        def list_supported_exchanges
          rows = query('v3/reference/exchanges', asset_class: 'stocks')['results'] || []
          rows.filter_map do |row|
            next if present(row['type']) && row['type'] != 'exchange'

            present(row['acronym'] || row['mic'] || row['operating_mic'])
          end.uniq.sort
        end

        def get_fundamentals(symbol)
          details = query("v3/reference/tickers/#{encode(symbol)}")['results'] || {}
          eps = earnings(symbol)
          price = last_price(symbol)
          ratio = pe_ratio(price, eps)
          { symbol: present(details['ticker']) || symbol, marketCap: numeric(details['market_cap']),
            currency: present(details['currency_name'])&.upcase, eps:, peRatio: ratio }.compact
        end

        private

        def pe_ratio(price, eps)
          price / eps.to_f if eps && price && !eps.zero?
        end

        def bar(row)
          return unless row && numeric(row['c']) && numeric(row['t'])

          ts = timestamp(row['t'])
          { ts:, close: row['c'] } if ts
        end

        def earnings(symbol)
          data = query('vX/reference/financials', ticker: symbol, limit: 1)
          income = data.dig('results', 0, 'financials', 'income_statement') || {}
          numeric(income.dig('diluted_earnings_per_share', 'value') || income.dig('basic_earnings_per_share', 'value'))
        end

        def last_price(symbol)
          get_quote(symbol)[:price]
        rescue Error
          nil
        end

        def query(path, **params)
          request(path, params.merge(apiKey: api_key), redirect: 'manual')
        end

        def validate(data)
          super
          return data unless data['status'].is_a?(String) && !%w[OK DELAYED].include?(data['status'])

          raise Error, 'Polygon rejected the request.'
        end

        def failed(response, _url)
          status = response[:status]
          if status == 429
            delay = retry_after(response.dig(:headers, 'retry-after'))
            raise Error.new('Polygon.io rate limit reached. Try again shortly.', 'RATE_LIMITED', delay), cause: nil
          end

          raise Error.new("Polygon.io request failed with status #{status}"), cause: nil
        end

        def retry_after(value)
          seconds = Float(value, exception: false)
          return seconds.ceil if seconds&.finite? && seconds >= 0

          [(Time.httpdate(value.to_s) - @clock.call).ceil, 0].max
        rescue ArgumentError
          nil
        end
      end
    end
  end
end
