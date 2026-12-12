# frozen_string_literal: true

require_relative 'core'

module Molecule
  # The optional read-through operation falls back to get and set.
  module Cache
    extend Core

    bond_type 'cache', error: 'Cache provider not configured. Call setProvider() first.'

    def self.get(key) = provider.get(key)
    def self.set(key, value, **) = provider.set(key, value, **)
    def self.delete(key) = provider.delete(key)
    def self.has?(key) = provider.has?(key)

    def self.get_or_set(key, **options, &factory)
      store = provider
      return store.get_or_set(key, **options, &factory) if store.respond_to?(:get_or_set)

      cached = store.get(key)
      return cached unless cached.nil? && !store.has?(key)

      factory.call.tap { |value| store.set(key, value, **options) }
    end
  end
end
