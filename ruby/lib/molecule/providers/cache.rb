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

      def set(key, value, ttl: nil, tags: [])
        detach(key)
        expiry = ttl && !ttl.zero? ? { ex: ttl } : {}
        @client.set(prefix + key, JSON.generate(value), **expiry)
        return if tags.empty?

        tags.each { |tag| @client.sadd?("#{prefix}_tag:#{tag}", key) }
        @client.set("#{prefix}_tags:#{key}", JSON.generate(tags), **expiry)
      end

      def has?(key) = @client.exists?(prefix + key)

      def delete(key) # rubocop:disable Naming/PredicateMethod -- mutates the cache
        detach(key)
        @client.del(prefix + key) == 1
      end

      def invalidate_tag(tag)
        index = "#{prefix}_tag:#{tag}"
        @client.smembers(index).each { |key| delete(key) }
        @client.del(index)
      end

      def ping = @client.ping

      def clear
        @client.scan_each(match: "#{prefix}*") { |key| @client.del(key) }
      end

      private

      def detach(key)
        index = "#{prefix}_tags:#{key}"
        raw = @client.get(index)
        return unless raw

        JSON.parse(raw).each { |tag| @client.srem?("#{prefix}_tag:#{tag}", key) }
      rescue JSON::ParserError
        nil
      ensure
        @client.del(index) if raw
      end
    end

    # Invalidate a namespace by rotating the generation shared across processes.
    class MemcachedCache < Cache
      # The npm memcached client escapes each line break with a literal backslash.
      SEPARATOR = "\\\n"

      def self.connect(servers: ENV.fetch('MEMCACHED_SERVERS'), **)
        require 'dalli'
        new(Dalli::Client.new(servers.split(','), raw: true), **)
      end

      def set(key, value, ttl: 0, tags: [])
        namespace = prefix
        detach(namespace, key)
        @client.set(namespace + key, JSON.generate(value), ttl, raw: true)
        return if tags.empty?

        tags.each { |tag| attach("#{namespace}_tag:#{tag}", namespace + key) }
        @client.set("#{namespace}_tags:#{key}", encode_lines(tags), ttl, raw: true)
      end

      def has?(key) = !@client.get(prefix + key).nil?
      def ping = @client.stats

      def delete(key)
        namespace = prefix
        detach(namespace, key)
        @client.delete(namespace + key)
      end

      def invalidate_tag(tag)
        namespace = prefix
        index = "#{namespace}_tag:#{tag}"
        lines(index).each { |key| @client.delete(key) if key.start_with?(namespace) }
        @client.delete(index)
      end

      def clear
        @client.incr(version_key, 1, nil, 2)
      end

      private

      def encode_lines(items) = items.join(SEPARATOR) + SEPARATOR

      def lines(index)
        @client.get(index).to_s.lines(chomp: true).map { |line| line.delete_suffix('\\') }.reject(&:empty?)
      end

      def attach(index, member)
        line = encode_lines([member])
        return if @client.append(index, line)
        return if @client.add(index, line, 0, raw: true)

        @client.append(index, line)
      end

      def detach(namespace, key)
        index = "#{namespace}_tags:#{key}"
        tags = lines(index)
        return if tags.empty?

        tags.each do |tag|
          log = "#{namespace}_tag:#{tag}"
          members = lines(log) - [namespace + key]
          members.empty? ? @client.delete(log) : @client.set(log, encode_lines(members), 0, raw: true)
        end
        @client.delete(index)
      end

      def version_key = "#{@prefix}__version__"

      def prefix
        @client.add(version_key, '1', 0, raw: true) unless @client.get(version_key)
        "#{@prefix}v#{@client.get(version_key)}:"
      end
    end
  end
end
