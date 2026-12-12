# frozen_string_literal: true

require_relative 'cache'

module Molecule
  module Providers
    # In-process cache with the same JSON boundary and TTL units as external stores.
    class MemoryCache < Cache
      def initialize
        require 'active_support'
        require 'active_support/cache'
        super(ActiveSupport::Cache::MemoryStore.new)
      end

      def set(key, value, ttl: nil) = @client.write(key, JSON.generate(value), expires_in: ttl)

      def get(key)
        raw = @client.read(key)
        JSON.parse(raw) if raw
      end

      def has?(key) = @client.exist?(key)
      def delete(key) = @client.delete(key)
      def clear = @client.clear
      def close = nil
    end
  end
end
