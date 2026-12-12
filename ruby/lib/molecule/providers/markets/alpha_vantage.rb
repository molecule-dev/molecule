# frozen_string_literal: true

require_relative 'equity'

module Molecule
  module Providers
    module Markets
      # Alpha Vantage reports some quota and lookup errors in successful responses.
      class AlphaVantage < Equity
        NAME = LABEL = 'Alpha Vantage'
        URL = 'https://www.alphavantage.co'
        PARAM = 'apikey'
        ENV_KEY = 'ALPHA_VANTAGE_API_KEY'
        BARS = { '1d' => 8, '5d' => 40, '1m' => 22, '3m' => 66, '6m' => 132,
                 '1y' => 264, '5y' => 1320, 'max' => 9_007_199_254_740_991 }.freeze

        def list_supported_exchanges = ['NYSE', 'NASDAQ', 'AMEX', 'BATS', 'NYSE ARCA', 'NYSE MKT', 'OTC']

        def get_quote(symbol)
          block = query('GLOBAL_QUOTE', symbol:)['Global Quote']
          raise Error, "Alpha Vantage returned no quote for symbol #{symbol}" unless present(block&.dig('05. price'))

          price = number(block['05. price'])
          raise Error, "Alpha Vantage returned no price for symbol #{block['01. symbol'] || symbol}" unless price

          { symbol: present(block['01. symbol']) || symbol, price:, currency: 'USD',
            ts: quote_time(block['07. latest trading day']) }
        end

        def get_historical(symbol, range)
          params = { symbol:, outputsize: %w[1y 5y max].include?(range) ? 'full' : 'compact' }
          data = series(range, params)
          return [] unless data.is_a?(Hash)

          data.sort.last([data.size, BARS.fetch(range)].min).filter_map do |date, row|
            close = number(row&.dig('4. close'))
            ts = bar_time(date)
            { ts:, close: } if ts && close
          end
        end

        def get_fundamentals(symbol)
          data = query('OVERVIEW', symbol:)
          currency = present(data['Currency']) unless data['Currency'] == 'None'
          { symbol: present(data['Symbol']) || symbol, marketCap: number(data['MarketCapitalization']),
            peRatio: number(data['PERatio']), eps: number(data['EPS']), dividendYield: number(data['DividendYield']),
            currency: }.compact
        end

        def search_symbol(keywords)
          matches(query('SYMBOL_SEARCH', keywords:)['bestMatches'], '1. symbol', '2. name', '4. region', '8. currency')
        end

        private

        def bar_time(date)
          iso(date.include?(' ') ? "#{date.tr(' ', 'T')}Z" : "#{date}T00:00:00Z")
        end

        def series(range, params)
          if %w[1d 5d].include?(range)
            query('TIME_SERIES_INTRADAY', **params, interval: '60min')['Time Series (60min)']
          else
            query('TIME_SERIES_DAILY', **params)['Time Series (Daily)']
          end
        end

        def quote_time(day)
          return timestamp(nil) unless present(day)

          iso("#{day}T00:00:00Z") || raise(Error, 'Alpha Vantage returned an invalid quote timestamp.')
        end

        def number(value)
          number = Float(value, exception: false)
          number if number&.finite?
        end

        def query(function, **params)
          request('query', { function:, apikey: api_key, **params }, redirect: 'manual')
        end

        def validate(data)
          super
          if /thank you for using alpha vantage/i.match?(data['Note'] || data['Information'])
            raise Error.new('Alpha Vantage rate limit reached. Try again shortly.', 'RATE_LIMITED')
          end
          raise Error, 'Alpha Vantage rejected the request.' if present(data['Error Message'])

          data
        end

        def failed(response, _url)
          status = response.fetch(:status)
          code = status == 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR'
          raise Error.new("Alpha Vantage request failed with status #{status}", code), cause: nil
        end
      end
    end
  end
end
