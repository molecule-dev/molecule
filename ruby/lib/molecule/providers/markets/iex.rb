# frozen_string_literal: true

require_relative 'equity'

module Molecule
  module Providers
    module Markets
      # IEX Cloud quote, chart, company, stats and symbol search endpoints.
      class Iex < Equity
        LABEL = NAME = 'IEX Cloud'
        PARAM = 'token'
        ENV_KEY = 'IEX_API_KEY'
        URL = 'https://cloud.iexapis.com/stable'

        def list_supported_exchanges = ['NYSE', 'NASDAQ', 'AMEX', 'BATS', 'NYSE ARCA', 'IEX', 'OTC']

        def get_quote(symbol)
          data = stock(symbol, 'quote')
          ticker = data['symbol'] || symbol
          price = numeric(data['latestPrice']) || numeric(data['close'])
          raise Error, "IEX Cloud returned no price for symbol #{ticker}" unless price

          { symbol: ticker, price:, currency: data['currency'] || 'USD', ts: timestamp(data['latestUpdate']),
            exchange: present(data['primaryExchange']) }.compact
        end

        def get_historical(symbol, range)
          data = stock(symbol, "chart/#{encode(range)}")
          return [] unless data.is_a?(Array)

          data.filter_map do |bar|
            next unless numeric(bar['close']) && bar['date']

            ts = iso("#{bar['date']}T#{present(bar['minute']) || '00:00'}:00Z")
            { ts:, close: bar['close'] } if ts
          end
        end

        def search_symbol(query)
          rows = request("search/#{encode(query)}", { token: api_key })
          matches(rows, 'symbol', 'securityName', 'exchange', 'currency')
        end

        def get_fundamentals(symbol)
          company = stock(symbol, 'company')
          stats = stock(symbol, 'stats')
          { symbol: company['symbol'] || symbol, marketCap: numeric(stats['marketcap']),
            peRatio: numeric(stats['peRatio']),
            eps: numeric(stats['ttmEPS']), dividendYield: numeric(stats['dividendYield'])&.fdiv(100) }.compact
        end

        private

        def stock(symbol, suffix) = request("stock/#{encode(symbol)}/#{suffix}", { token: api_key })
        def validate(body) = body

        def failed(response, url)
          if response[:status] == 402
            message = "IEX Cloud quota exhausted or payment required for #{url} (status 402)"
            raise Error.new(message, 'RATE_LIMITED'), cause: nil
          end

          raise Error.new("IEX Cloud request to #{url} failed with status #{response[:status]}"), cause: nil
        end
      end
    end
  end
end
