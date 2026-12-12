# frozen_string_literal: true

require 'securerandom'
require_relative '../analytics'

module Molecule
  module Providers
    # Limits and time arithmetic are expressed in milliseconds to match the wire contract.
    class RateLimits
      SAFE = 0..9_007_199_254_740_991
      INVALID = 'Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer'

      def initialize(clock: -> { (Time.now.to_r * 1000).floor }, **options)
        @clock = clock
        @config = { max: 100, windowMs: 60_000 }
        configure(options)
      end

      def configure(options)
        @config = validate(@config.merge(normalize_keys(options))).freeze
      end

      def remaining(key) = check(key).fetch(:remaining)
      alias get_remaining remaining

      private

      def normalize_keys(options)
        return {} if options.nil?

        options.each_with_object({}) do |(k, v), out|
          mapped = { 'window_ms' => :windowMs, 'key_prefix' => :keyPrefix }.fetch(k.to_s, k.to_sym)
          out[mapped] = v
        end
      end

      def safe?(value) = value.is_a?(Integer) && SAFE.cover?(value)

      def validate(options)
        window = options[:windowMs]
        raise RangeError, INVALID unless safe?(window) && window.positive? && safe?(options[:max])

        options
      end

      def limits(options)
        options ? validate(@config.merge(normalize_keys(options).slice(:windowMs, :max).compact)) : @config
      end

      def validate_cost(cost)
        raise RangeError, 'Rate limit cost must be a positive safe integer' unless safe?(cost) && cost.positive?
      end

      def key_for(key)
        prefix = @config[:keyPrefix]
        prefix.to_s.empty? ? key : "#{prefix}:#{key}"
      end

      def result(count, allowed, start, options)
        total = options.fetch(:max)
        deadline = start + options.fetch(:windowMs)
        data = { total:, allowed:, remaining: [total - count, 0].max, resetAt: Time.at(0, deadline, :millisecond).utc }
        data[:retryAfter] = [1, ((deadline - @clock.call) / 1000.0).ceil].max unless allowed
        data
      end
    end

    # Bounded fixed-window storage. A full table never evicts an active quota.
    class MemoryRateLimit < RateLimits
      def initialize(**)
        super
        @lock = Mutex.new
        @store = {}
      end

      def check(key)
        @lock.synchronize do
          count, start, settings = bucket(key_for(key), @config)
          result(count, count < settings[:max], start, settings)
        end
      end

      def consume(key, cost = 1, options = nil)
        validate_cost(cost)
        settings = limits(options)
        @lock.synchronize { debit(key_for(key), cost, settings, options) }
      end

      def reset(key)
        @lock.synchronize { @store.delete(key_for(key)) }
        nil
      end

      def refund(key, cost = 1)
        raise RangeError, 'Refund cost must be a safe integer' unless cost.is_a?(Integer) && cost <= SAFE.end
        return if cost <= 0

        @lock.synchronize { credit(key_for(key), cost) }
      end

      private

      def credit(key, cost)
        count, start, settings = @store[key]
        return unless start && @clock.call - start < settings[:windowMs]

        count > cost ? @store[key] = [count - cost, start, settings] : @store.delete(key)
        nil
      end

      def debit(key, cost, defaults, overrides)
        count, start, prior = bucket(key, defaults)
        settings = prior.merge(overrides.to_h.slice(:windowMs, :max).compact)
        allowed = count + cost <= settings[:max]
        if allowed
          count += cost
          @store[key] = [count, start, settings]
        end
        result(count, allowed, start, settings)
      end

      def bucket(key, settings)
        now = @clock.call
        existing = @store[key]
        return existing if existing && now - existing[1] < existing.last[:windowMs]

        @store.delete(key)
        return [0, now, settings] if @store.size < 10_000

        reclaim(now, settings)
      end

      def reclaim(now, settings)
        key, (_, start, prior) = @store.min_by { |_, (_, time, limits)| time + limits[:windowMs] }
        return [settings[:max], start, settings.merge(windowMs: prior[:windowMs])] if now - start < prior[:windowMs]

        @store.delete(key)
        [0, now, settings]
      end
    end
  end
end
