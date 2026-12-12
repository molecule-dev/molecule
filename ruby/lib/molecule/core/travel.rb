# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-travel.
  module Travel
    extend Core

    bond_type 'travel', error: "Travel provider not configured. Bond one first using bond('travel', provider)."

    def self.search_trip_options(options)
      provider.search_trip_options(options)
    end

    def self.search_activities(options)
      provider.search_activities(options)
    end

    def self.search_cars(options)
      provider.search_cars(options)
    end
  end
end
