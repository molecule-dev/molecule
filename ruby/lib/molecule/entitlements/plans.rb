# frozen_string_literal: true

require 'time'

module Molecule
  # Tier and plan enforcement for API requests.
  module Entitlements
    # Invalidate outstanding reads on plan changes. Avoid holding the cache mutex across database calls.
    class Plans
      DEFAULT = ->(key, *) { key }
      Entry = Data.define(:state, :until_ms)

      def initialize
        @lock = Mutex.new
        @generation = 0
        @entries = {}
        @ttl = 300_000
        @max = 50_000
        @resolver = DEFAULT
      end

      def configure(**options)
        @lock.synchronize do
          @ttl = options[:ttl_ms] || @ttl
          @max = options[:max_entries] || @max
          @resolver = options[:effective_plan_key_resolver] || DEFAULT if options.key?(:effective_plan_key_resolver)
        end
      end

      def invalidate(id)
        @lock.synchronize do
          @generation += 1
          @entries.delete(id)
        end
      end

      def clear
        @lock.synchronize do
          @generation += 1
          @entries.clear
        end
      end

      def size = @lock.synchronize { @entries.size }

      def sweep
        now = now_ms
        @lock.synchronize { @entries.delete_if { |_, entry| entry.until_ms <= now } }
      end

      def state(id)
        now = now_ms
        previous, version, resolver = @lock.synchronize { [@entries[id], @generation, @resolver] }
        return previous.state.dup if previous && previous.until_ms > now

        user = Database.find_by_id('users', id) || {}
        entry = resolve(id, user.transform_keys(&:to_sym), now, resolver)
        store(id, entry, version)
        entry.state.dup
      end

      private

      def now_ms = (Time.now.to_r * 1000).floor

      def store(id, entry, version)
        @lock.synchronize do
          return unless @generation == version

          @entries.shift if @entries.size >= @max
          @entries[id] = entry
        end
      end

      def expiry_ms(value)
        return unless value

        time = value.is_a?(Time) || value.is_a?(Date) ? value.to_time : Time.parse(value.to_s)
        (time.to_r * 1000).floor
      rescue ArgumentError
        nil
      end

      def resolve(id, user, now, resolver)
        expiry = expiry_ms(user[:planExpiresAt])
        key = expiry && expiry < now ? nil : user[:planKey]
        key = user[:isAnonymous] ? 'anonymous' : resolver.call(key, user[:planExpiresAt], id)
        Entry.new({ planKey: key, planExpiresAt: user[:planExpiresAt] }.freeze, deadline(key, expiry, now))
      end

      def deadline(key, expiry, now)
        deadline = now + @lock.synchronize { @ttl }
        deadline = [deadline, expiry].min if key && key != 'anonymous' && expiry && expiry > now
        deadline
      end
    end

    PLANS = Plans.new

    def self.configure_plan_cache(**) = PLANS.configure(**)
    def self.clear_plan_cache = PLANS.clear
    def self.plan_cache_size = PLANS.size
    def self.cached_plan_state(id) = PLANS.state(id)
    def self.cached_plan_key(id) = cached_plan_state(id)[:planKey]
    def self.invalidate_cached_plan_key(id) = PLANS.invalidate(id)
    def self.sweep_expired_plan_cache_entries = PLANS.sweep
  end
end
