# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-flights.
  module Flights
    extend Core

    bond_type 'flights', error: "Flights provider not configured. Bond one first using bond('flights', provider)."

    def self.search_flights(options)
      provider.search_flights(options)
    end

    def self.get_offer(offer_id)
      provider.get_offer(offer_id)
    end

    def self.price_offer(offer_id)
      provider.price_offer(offer_id)
    end
  end
end
