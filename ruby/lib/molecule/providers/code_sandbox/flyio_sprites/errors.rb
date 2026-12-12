# frozen_string_literal: true

require 'time'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Base error class for Fly Sprites code-sandbox failures.
        class Error < StandardError; end

        # Structured error returned by the Sprites REST API.
        class APIError < Error
          attr_reader :status_code, :error_code

          def initialize(message, status_code: nil, error_code: nil)
            @status_code = status_code
            @error_code = error_code
            super(message)
          end

          alias status status_code
        end

        # Error raised when a sprite command exits with a non-zero exit code.
        class ExecError < Error
          attr_reader :result

          def initialize(message, result)
            @result = result
            super(message)
          end
        end

        # Shared helpers for duck-typed SDK/client dispatch and normalization.
        module Dispatch
          module_function

          def shell_quote(value) = "'#{value.to_s.gsub("'", "'\\\\''")}'"

          def to_iso(value)
            return nil if value.nil? || value == ''

            time = value.is_a?(Time) ? value : Time.parse(value.to_s)
            time.utc.iso8601(3)
          rescue ArgumentError
            nil
          end

          def not_found?(error) = read_attr(error, :statusCode, :status_code, :status) == 404

          def to_exec_result(result)
            {
              stdout: read_attr(result, :stdout).to_s,
              stderr: read_attr(result, :stderr).to_s,
              exitCode: (read_attr(result, :exitCode, :exit_code) || 0).to_i
            }
          end

          def extract_exec_result(error)
            res = error.respond_to?(:result) ? error.result : nil
            res ? to_exec_result(res) : nil
          end

          def read_attr(obj, *keys)
            return nil if obj.nil?

            obj.is_a?(Hash) ? read_hash(obj, keys) : read_method(obj, keys)
          end

          def read_hash(hash, keys)
            keys.each do |key|
              return hash[key] if hash.key?(key)
              return hash[key.to_s] if hash.key?(key.to_s)
            end
            nil
          end

          def read_method(obj, keys)
            keys.each { |key| return obj.public_send(key) if obj.respond_to?(key) }
            nil
          end

          def supports?(obj, *names)
            return false if obj.nil?

            if obj.is_a?(Hash)
              names.any? { |n| !obj[n].nil? || !obj[n.to_s].nil? }
            else
              names.any? { |n| obj.respond_to?(n) }
            end
          end

          def invoke(obj, names, *, **kwargs)
            callable = resolve_callable(obj, names)
            raise Error, "Target does not support #{names.first}" unless callable

            kwargs.empty? ? callable.call(*) : callable.call(*, **kwargs)
          end

          def resolve_callable(obj, names)
            return resolve_hash_callable(obj, names) if obj.is_a?(Hash)

            names.each { |name| return obj.method(name) if obj.respond_to?(name) }
            nil
          end

          def resolve_hash_callable(hash, names)
            names.each do |name|
              val = hash[name] || hash[name.to_s]
              return val if val.respond_to?(:call)
            end
            nil
          end

          def normalize_hash(input) = input.is_a?(Hash) ? input.transform_keys(&:to_sym) : {}

          def pick_opt(hash, *keys, default: nil)
            keys.each do |key|
              return hash[key] if hash.key?(key) && !hash[key].nil?
              return hash[key.to_s] if hash.key?(key.to_s) && !hash[key.to_s].nil?
            end
            default
          end
        end
      end
    end
  end
end
