# frozen_string_literal: true

require_relative '../../../i18n'
require_relative '../../../logger'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # StandardError supporting an explicit cause (or suppressed cause) and optional error code.
        class CausedError < StandardError
          attr_reader :code

          def initialize(message = nil, cause: :inherit, code: nil)
            @explicit_cause = cause
            @code = code
            super(message)
          end

          def cause
            return nil if @explicit_cause.nil?
            return super if @explicit_cause == :inherit

            @explicit_cause
          end
        end

        # Error raised when a lifecycle or transfer abort signal fires.
        class AbortError < StandardError
          def initialize(message = 'This operation was aborted')
            super
          end
        end

        # Lightweight cancellation signal compatible with Molecule::HTTP::Signal and JS AbortSignal.
        class AbortSignal
          attr_reader :reason

          def initialize(aborted: false, reason: nil, sources: nil, deadline: nil)
            @aborted = aborted
            @reason = reason
            @sources = sources
            @deadline = deadline
            @mutex = Mutex.new
          end

          def self.abort(reason = AbortError.new)
            new(aborted: true, reason:)
          end

          def self.timeout(milliseconds)
            deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (milliseconds / 1000.0)
            new(deadline:, reason: AbortError.new("The operation timed out after #{milliseconds}ms"))
          end

          def self.any(signals)
            new(sources: Array(signals).compact)
          end

          def aborted?
            return true if @mutex.synchronize { @aborted }
            return true if expired?

            Array(@sources).any? { |source| Support.signal_aborted?(source) }
          end

          def abort_reason
            return @reason if @mutex.synchronize { @aborted }
            return @reason if expired?

            aborted_source = Array(@sources).find { |source| Support.signal_aborted?(source) }
            aborted_source ? Support.signal_reason(aborted_source) : nil
          end

          def throw_if_aborted!
            raise(abort_reason || AbortError.new) if aborted?
          end

          def trigger!(reason = AbortError.new)
            @mutex.synchronize do
              return if @aborted

              @aborted = true
              @reason = reason
            end
          end

          private

          def expired?
            @deadline && Process.clock_gettime(Process::CLOCK_MONOTONIC) >= @deadline
          end
        end

        # Controller owning a mutable AbortSignal.
        class AbortController
          attr_reader :signal

          def initialize
            @signal = AbortSignal.new
          end

          def abort(reason = AbortError.new)
            @signal.trigger!(reason)
          end
        end

        # Shared helpers for i18n, clock, config lookup, and signal inspection.
        module Support
          module_function

          def translate(key, values = nil, default: nil)
            Molecule::I18n.t(key, values, default:)
          end

          def now_ms(clock = nil)
            return (Time.now.to_f * 1000).to_i unless clock

            value = clock.call
            value.is_a?(Time) ? (value.to_f * 1000).to_i : value.to_i
          end

          def now_time(clock = nil)
            return Time.now.utc unless clock

            value = clock.call
            value.is_a?(Time) ? value.utc : Time.at(value.to_f / 1000.0).utc
          end

          def sleep_ms(milliseconds, sleeper = nil)
            return unless milliseconds.positive?
            return sleeper.call(milliseconds) if sleeper

            Kernel.sleep(milliseconds / 1000.0)
          end

          def signal_aborted?(signal)
            return false unless signal
            return signal.aborted? if signal.respond_to?(:aborted?)
            return signal.aborted if signal.respond_to?(:aborted)

            false
          end

          def signal_reason(signal)
            return AbortError.new unless signal
            return signal.abort_reason || AbortError.new if signal.respond_to?(:abort_reason)
            return signal.reason || AbortError.new if signal.respond_to?(:reason)

            AbortError.new
          end

          def check_aborted!(signal)
            raise signal_reason(signal) if signal_aborted?(signal)
          end

          def fetch_opt(hash, camel, snake = nil)
            return nil unless hash.is_a?(Hash)

            keys = [camel.to_sym, camel.to_s]
            keys.push(snake.to_sym, snake.to_s) if snake
            key = keys.find { |candidate| hash.key?(candidate) }
            key ? hash[key] : nil
          end

          def key_present?(hash, camel, snake = nil)
            return false unless hash.is_a?(Hash)

            keys = [camel.to_sym, camel.to_s]
            keys.push(snake.to_sym, snake.to_s) if snake
            keys.any? { |candidate| hash.key?(candidate) }
          end

          def log(logger, level, message, meta = nil)
            target = logger || Molecule::Logger
            return unless target.respond_to?(level)

            meta ? target.public_send(level, message, meta) : target.public_send(level, message)
          end

          def parse_strict_port(raw)
            text = raw.to_s.strip
            return nil unless /\A\d+\z/.match?(text)

            port = text.to_i
            (1..65_535).cover?(port) ? port : nil
          end

          def positive_safe_int?(value)
            value.is_a?(Integer) && value.positive? && value <= 9_007_199_254_740_991
          end

          def non_negative_safe_int?(value)
            value.is_a?(Integer) && value >= 0 && value <= 9_007_199_254_740_991
          end
        end
      end
    end
  end
end
