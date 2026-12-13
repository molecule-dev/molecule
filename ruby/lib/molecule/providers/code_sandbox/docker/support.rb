# frozen_string_literal: true

require 'json'
require 'resolv'
require_relative '../../../http'
require_relative '../../../i18n'
require_relative '../../../logger'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Error carrying the HTTP status returned by the Docker Engine API.
        class ApiError < StandardError
          attr_reader :status

          def initialize(message, status = nil)
            super(message)
            @status = status
          end
        end

        DockerApiError = ApiError

        # Shared value access, escaping, validation, and invocation helpers.
        module Support
          module_function

          def fetch_key(hash, key)
            return nil unless hash.is_a?(Hash)

            sym = key.to_sym
            return hash[sym] if hash.key?(sym)

            str = key.to_s
            hash.key?(str) ? hash[str] : nil
          end

          def key_present?(hash, *keys)
            return false unless hash.is_a?(Hash)

            keys.any? { |k| hash.key?(k.to_sym) || hash.key?(k.to_s) }
          end

          def dig_field(obj, *keys)
            keys.reduce(obj) { |acc, key| fetch_key(acc, key) }
          end

          def opt(hash, *keys, default: nil)
            return default unless hash.is_a?(Hash)

            keys.each do |key|
              val = fetch_key(hash, key)
              return val unless val.nil?
            end
            default
          end

          def normalize_config(config = nil, kwargs = {})
            base = config.is_a?(Hash) ? config.transform_keys(&:to_sym) : {}
            base.merge(kwargs.transform_keys(&:to_sym))
          end

          def encode_component(value) = Molecule::HTTP.encode(value)

          def shell_quote(str)
            "'#{str.to_s.gsub("'") { "'\\''" }}'"
          end

          def valid_ipv4?(str)
            str.is_a?(String) && !str.include?('/') && Resolv::IPv4::Regex.match?(str)
          end

          def valid_ip?(str)
            return false unless str.is_a?(String) && !str.include?('/')

            Resolv::IPv4::Regex.match?(str) || Resolv::IPv6::Regex.match?(str)
          end

          def invoke_request(callable, path, method = 'GET', body = nil, opts = {})
            invoke_positional(callable, path, method, body, opts[:timeout_ms], opts[:headers])
          end

          def invoke_positional(callable, *args)
            limit = max_positional_args(callable)
            return callable.call(*args) if limit.nil?

            callable.call(*args.first(limit))
          end

          def max_positional_args(callable)
            params = callable.respond_to?(:parameters) ? callable.parameters : callable.method(:call).parameters
            return nil if params.any? { |type, _| type == :rest }

            params.count { |type, _| %i[req opt].include?(type) }
          end

          def callable_arity(callable)
            return callable.arity if callable.respond_to?(:arity)

            callable.method(:call).arity
          end

          def api_error(method, path, status, body_text)
            msg = Molecule::I18n.t(
              'codeSandbox.docker.error.apiError',
              { method:, path:, status: status.to_s, error: body_text.to_s },
              default: 'Docker API {{method}} {{path}}: {{status}} {{error}}'
            )
            ApiError.new(msg, status)
          end

          def log_event(logger, level, message, meta = nil)
            return unless logger

            if logger.is_a?(Hash)
              cb = fetch_key(logger, level)
              invoke_positional(cb, message, meta) if cb
            elsif logger.respond_to?(level)
              meta.nil? ? logger.public_send(level, message) : logger.public_send(level, message, meta)
            end
          end

          def default_sleeper
            ->(ms) { sleep(ms / 1000.0) if ms.to_f.positive? }
          end

          def default_clock
            -> { (Process.clock_gettime(Process::CLOCK_MONOTONIC) * 1000).to_i }
          end
        end
      end
    end
  end
end
