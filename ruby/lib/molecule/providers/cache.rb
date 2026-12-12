# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    # Values cross language boundaries as JSON, including false and null.
    class Cache
      def initialize(client, prefix: 'molecule:')
        raise ArgumentError unless prefix.match?(/\A[\w:-]+\z/)

        @client = client
        @prefix = prefix
      end

      def get(key)
        raw = @client.get(prefix + key)
        JSON.parse(raw) if raw
      rescue JSON::ParserError
        raw
      end

      def get_many(keys)
        keys.each_with_object({}) { |key, result| result[key] = get(key) if has?(key) }
      end

      def set_many(entries, **options)
        entries.each { |key, value| set(key, value, **options) }
      end

      def delete_many(keys)
        keys.count { |key| delete(key) }
      end

      def get_or_set(key, **options)
        return get(key) if has?(key)

        yield.tap { |value| set(key, value, **options) }
      end

      def close = @client.close

      private

      attr_reader :prefix
    end

    # SCAN is scoped to the client's own namespace.
    class RedisCache < Cache
      def self.connect(url: ENV.fetch('REDIS_URL'), **)
        require 'redis'
        new(Redis.new(url:), **)
      end

      def set(key, value, ttl: nil)
        @client.set(prefix + key, JSON.generate(value), ex: ttl)
      end

      def has?(key) = @client.exists?(prefix + key)
      def delete(key) = @client.del(prefix + key) == 1 # rubocop:disable Naming/PredicateMethod -- mutates the cache

      def clear
        @client.scan_each(match: "#{prefix}*") { |key| @client.del(key) }
      end
    end

    # Invalidate a namespace by rotating the generation shared across processes.
    class MemcachedCache < Cache
      def self.connect(servers: ENV.fetch('MEMCACHED_SERVERS'), **)
        require 'dalli'
        new(Dalli::Client.new(servers.split(','), raw: true), **)
      end

      def set(key, value, ttl: 0)
        @client.set(prefix + key, JSON.generate(value), ttl, raw: true)
      end

      def has?(key) = !@client.get(prefix + key).nil?
      def delete(key) = @client.delete(prefix + key)

      def clear
        @client.incr(version_key, 1, nil, 2)
      end

      private

      def version_key = "#{@prefix}__version__"

      def prefix
        @client.add(version_key, '1', 0, raw: true) unless @client.get(version_key)
        "#{@prefix}v#{@client.get(version_key)}:"
      end
    end
  end
end
