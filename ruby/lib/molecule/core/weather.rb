# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-weather.
  module Weather
    extend Core

    bond_type 'weather', error: "Weather provider not configured. Bond one first using bond('weather', provider)."

    def self.get_current(location)
      provider.get_current(location)
    end

    def self.get_forecast(location, days = nil)
      provider.get_forecast(location, days)
    end

    def self.get_hourly(location, hours = nil)
      provider.get_hourly(location, hours)
    end
  end
end
