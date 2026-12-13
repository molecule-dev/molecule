# frozen_string_literal: true

require_relative 'named'

module Molecule
  # Wearable providers are resolved by device vendor.
  module Wearable
    extend Named

    TYPE = 'wearable'

    def self.provider(name) = require_provider(name)
    def self.list_providers = providers.keys

    def self.missing(name)
      "Wearable provider '#{name}' not configured. Call setProvider('#{name}', provider) first."
    end
  end
end
