# frozen_string_literal: true

require_relative 'cache'

module Molecule
  module Providers
    # Successful reads refresh LRU ordering without extending the expiry time.
    class MemoryCache < Cache
      Entry = Data.define(:value, :expires, :tags)

      def initialize(max_size: 1000, default_ttl: nil, clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) })
        super({})
        @limit = max_size
        @ttl = default_ttl
        @clock = clock
        @lock = Mutex.new
      end

      def set(key, value, ttl: nil, tags: [])
        ttl ||= @ttl
        expires = @clock.call + ttl if ttl && !ttl.zero?
        @lock.synchronize do
          @client.delete(key)
          @client.shift if @client.size >= @limit
          @client[key] = Entry.new(value, expires, tags.dup.freeze)
        end
        nil
      end

      def get(key)
        @lock.synchronize do
          entry = lookup(key)
          return unless entry

          @client.delete(key)
          @client[key] = entry
          entry.value
        end
      end

      def has?(key) = @lock.synchronize { !lookup(key).nil? }
      def delete(key) = @lock.synchronize { !@client.delete(key).nil? }
      def clear = @lock.synchronize { @client.clear }
      alias close clear

      def invalidate_tag(tag)
        @lock.synchronize { @client.delete_if { |_, entry| entry.tags.include?(tag) } }
      end

      private

      def lookup(key)
        entry = @client[key]
        return entry unless entry&.expires && entry.expires <= @clock.call

        @client.delete(key)
        nil
      end
    end
  end
end
