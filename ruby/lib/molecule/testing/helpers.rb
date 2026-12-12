# frozen_string_literal: true

require 'securerandom'

module Molecule
  module Testing
    # Externally resolvable or rejectable thread-safe future.
    class Deferred
      def initialize
        @mutex = Mutex.new
        @cv = ConditionVariable.new
        @settled = false
        @value = nil
        @error = nil
      end

      def promise
        self
      end

      def resolve(value = nil)
        @mutex.synchronize do
          return if @settled

          @settled = true
          @value = value
          @cv.broadcast
        end
      end

      def reject(error)
        @mutex.synchronize do
          return if @settled

          @settled = true
          @error = error
          @cv.broadcast
        end
      end

      def value
        @mutex.synchronize do
          @cv.wait(@mutex) until @settled
          raise @error if @error

          @value
        end
      end
    end

    # Callable spy recording invocations, arguments, and return values.
    class Spy
      attr_reader :calls

      def initialize(implementation = nil)
        @implementation = implementation
        @calls = []
      end

      def call(*args)
        entry = { args:, result: nil }
        @calls << entry
        entry[:result] = @implementation.call(*args) if @implementation
        entry[:result]
      end

      def call_count
        @calls.length
      end

      def reset
        @calls.clear
      end
    end

    # Generic async/polling, assertion, spy, and random test helpers.
    module Helpers
      ALPHANUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

      module_function

      def wait(millis)
        sleep(millis / 1000.0)
        nil
      end

      def wait_for(condition, options = nil)
        timeout = option_value(options, :timeout, 5000)
        interval = option_value(options, :interval, 100)
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (timeout / 1000.0)
        loop do
          return nil if condition.call
          break if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline

          wait(interval)
        end
        raise StandardError, "waitFor timed out after #{timeout}ms"
      end

      def option_value(options, key, fallback)
        return fallback unless options.is_a?(Hash)

        options[key] || options[key.to_s] || fallback
      end

      def create_deferred
        Deferred.new
      end

      def expect_throws(callable = nil, error_type = nil, &block)
        target = block || callable
        sentinel = StandardError.new('Expected function to throw')
        target.call
        raise sentinel
      rescue StandardError => e
        raise e if e.equal?(sentinel)

        if error_type && !e.is_a?(error_type)
          raise StandardError, "Expected error of type #{error_type.name}, got #{e.class.name}"
        end

        e
      end

      def create_spy(implementation = nil, &block)
        Spy.new(block || implementation)
      end

      def random_string(length = 10)
        Array.new(length) { ALPHANUM[SecureRandom.random_number(ALPHANUM.length)] }.join
      end

      def random_email
        "#{random_string(8)}@test.molecule.dev"
      end

      def random_uuid
        SecureRandom.uuid
      end
    end
  end
end
