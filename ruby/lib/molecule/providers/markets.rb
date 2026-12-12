# frozen_string_literal: true

require_relative 'markets/alpha_vantage'
require_relative 'markets/iex'
require_relative 'markets/polygon'
require_relative 'markets/ecb'
require_relative 'markets/coin_gecko'
require_relative 'markets/coin_market_cap'
require_relative 'markets/open_exchange'

module Molecule
  module Providers
    # Currency, equity and digital asset data providers.
    module Markets
      FACTORIES = {
        'equity-prices-alpha-vantage' => [:'equity-prices', -> { AlphaVantage.from_env }],
        'equity-prices-iex' => [:'equity-prices', -> { Iex.from_env }],
        'equity-prices-polygon' => [:'equity-prices', -> { Polygon.from_env }],
        'crypto-prices-coingecko' => [:'crypto-prices', -> { CoinGecko.from_env }],
        'crypto-prices-coinmarketcap' => [:'crypto-prices', -> { CoinMarketCap.from_env }],
        'fx-rates-ecb' => [:'fx-rates', -> { Ecb.new(base_url: ENV.fetch('ECB_FX_BASE_URL', Ecb::URL)) }],
        'fx-rates-openexchange' => [:'fx-rates', lambda {
          OpenExchange.new(base_url: ENV.fetch('OPENEXCHANGE_FX_BASE_URL', OpenExchange::URL))
        }]
      }.freeze
    end
  end
end
