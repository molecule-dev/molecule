# frozen_string_literal: true

require_relative 'rate_limits'

module Molecule
  module Providers
    # Keep one sorted-set member per token for interoperability with the npm provider.
    class RedisRateLimit < RateLimits
      CONSUME = <<~LUA
        redis.call('ZREMRANGEBYSCORE',KEYS[1],0,ARGV[1])
        local used = redis.call('ZCARD',KEYS[1])
        local cost = tonumber(ARGV[4])
        if used + cost > tonumber(ARGV[3]) then return {0,used} end
        for n=1,cost do
          redis.call('ZADD',KEYS[1],ARGV[2],ARGV[6] .. ':' .. n)
        end
        redis.call('PEXPIRE',KEYS[1],ARGV[5])
        return {1,used+cost}
      LUA

      def initialize(client: nil, prefix: 'rl:', fail_mode: ENV.fetch('REDIS_RATE_LIMIT_FAIL_MODE', 'closed'), **)
        super(**)
        @client = client || connect
        @prefix = prefix
        @open = fail_mode == 'open'
      end

      def check(key)
        now = @clock.call
        count = count_in_window(key, now)
        result(count, count < @config[:max], now, @config)
      rescue StandardError
        fallback('check', now, @config, 1)
      end

      def consume(key, cost = 1, options = nil)
        settings = limits(options)
        validate_cost(cost)
        if cost > 1000 && cost <= settings[:max]
          raise RangeError, 'A Redis rate limit operation can consume at most 1000 tokens'
        end

        debit(key, cost, settings, @clock.call)
      end

      def reset(key)
        @client.del(key_for(key))
        nil
      rescue StandardError
        report('reset')
        raise
      end

      def refund(key, cost = 1)
        return if cost <= 0
        raise RangeError, 'Refund cost must be a safe integer' unless safe?(cost)

        credit(key, cost)
      end

      private

      def connect
        require 'redis'
        return Redis.new(url: ENV['REDIS_URL']) if ENV['REDIS_URL']

        Redis.new(host: ENV.fetch('REDIS_HOST', 'localhost'), port: ENV.fetch('REDIS_PORT', 6379).to_i,
                  password: ENV.fetch('REDIS_PASSWORD', nil))
      end

      def key_for(key) = @prefix + super

      def count_in_window(key, now)
        full_key = key_for(key)
        _, count = @client.pipelined do |batch|
          batch.zremrangebyscore(full_key, 0, now - @config[:windowMs])
          batch.zcard(full_key)
        end
        raise 'Invalid Redis window count' unless safe?(count)

        count
      end

      def credit(key, cost)
        @client.zremrangebyrank(key_for(key), -cost, -1)
        nil
      rescue StandardError
        report('refund')
      end

      def debit(key, cost, settings, now)
        window = settings[:windowMs]
        args = [now - window, now, settings[:max], cost, window, SecureRandom.uuid]
        reply = @client.eval(CONSUME, keys: [key_for(key)], argv: args)
        validate_result(reply, cost, settings[:max])
        result(reply.last, reply.first == 1, now, settings)
      rescue StandardError
        fallback('consume', now, settings, cost)
      end

      def validate_result(reply, cost, maximum)
        valid = reply.is_a?(Array) && reply.size == 2 && safe?(reply.last)
        return if valid && (reply.first.zero? || (reply.first == 1 && reply.last.between?(cost, maximum)))

        raise 'Invalid Redis consume result'
      end

      def report(operation)
        Molecule::Analytics.track_bond_failure(bond: 'rate-limit-redis', operation:,
                                               error: RuntimeError.new("Redis #{operation} failed"))
      end

      def fallback(operation, now, settings, cost)
        report(operation)
        count = @open ? 0 : settings[:max]
        result(count, count + cost <= settings[:max], now, settings)
      end
    end
  end
end
