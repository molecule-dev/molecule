# frozen_string_literal: true

require_relative 'markets/ecb'
require_relative 'markets/open_exchange'

module Molecule
  module Providers
    # Currency, equity and digital asset data providers.
    module Markets
      FACTORIES = {
        'fx-rates-ecb' => [:'fx-rates', -> { Ecb.new(base_url: ENV.fetch('ECB_FX_BASE_URL', Ecb::URL)) }],
        'fx-rates-openexchange' => [:'fx-rates', lambda {
          OpenExchange.new(base_url: ENV.fetch('OPENEXCHANGE_FX_BASE_URL', OpenExchange::URL))
        }]
      }.freeze
    end
  end
end
