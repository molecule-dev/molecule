# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Transient fault retry helper for Docker Engine API calls.
        module Retry
          TRANSIENT_RE = /Docker API timeout|ECONNRESET|EPIPE|socket hang ?up|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT/i
          DEFAULT_BACKOFF = ->(attempt) { 400 * attempt }

          module_function

          def with_transient_retry(operation = nil, opts = nil, **kwargs, &block)
            callable = operation || block
            options = Support.normalize_config(opts, kwargs)
            run_attempts(callable, options, options.fetch(:attempts, 3))
          end

          def run_attempts(callable, options, attempts)
            (1..attempts).each do |attempt|
              return callable.call
            rescue StandardError => e
              raise if !transient_error?(e) || attempt == attempts

              adopted = try_adopt(options)
              return adopted unless adopted.nil?

              warn_and_wait(options, attempt, attempts, e)
            end
          end

          def transient_error?(error)
            TRANSIENT_RE.match?(error.message.to_s)
          end

          def try_adopt(options)
            on_retry = Support.opt(options, :onRetry, :on_retry)
            return nil unless on_retry

            on_retry.call
          rescue StandardError
            nil
          end

          def warn_and_wait(options, attempt, attempts, error)
            label = options[:label]
            msg = "Docker API transient failure on #{label} (attempt #{attempt}/#{attempts}) — retrying"
            Support.log_event(options[:log], :warn, msg, { error: error.message })
            backoff = Support.opt(options, :delayMs, :delay_ms, default: DEFAULT_BACKOFF)
            sleeper = options[:sleeper] || Support.default_sleeper
            sleeper.call(backoff.call(attempt))
          end
        end
      end
    end
  end
end
