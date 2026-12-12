# frozen_string_literal: true

require 'time'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Base error class for E2B code-sandbox failures.
        class Error < StandardError; end

        # Raised when a sandbox positively does not exist (HTTP 404).
        class SandboxNotFoundError < Error
          def name = 'SandboxNotFoundError'
        end

        # Raised when a resource (such as a sandbox file) is not found.
        class NotFoundError < Error
          def name = 'NotFoundError'
        end

        # Raised when a file inside a sandbox is not found.
        class FileNotFoundError < NotFoundError
          def name = 'FileNotFoundError'
        end

        # Normalized filesystem access error carrying a POSIX-style code (e.g. ENOENT).
        class FileAccessError < Error
          attr_reader :code

          def initialize(message, code: 'ENOENT')
            @code = code
            super(message)
          end
        end

        # Raised when an E2B command exits with a non-zero exit code.
        class CommandExitError < Error
          attr_reader :result

          def initialize(result, message = nil)
            @result = result
            code = result.is_a?(Hash) ? (result[:exitCode] || result['exitCode']) : nil
            super(message || "exit status #{code}")
          end

          def name = 'CommandExitError'
        end

        # Raised when a command or snapshot wait exceeds its deadline.
        class TimeoutError < Error
          def name = 'TimeoutError'
        end

        # Raised when a sandbox cannot serve requests because it is paused or stopped.
        class SandboxNotRunningError < Error
          def name = 'SandboxNotRunningError'
        end

        # Shared formatting and classification helpers.
        module Formatters
          module_function

          def shell_quote(value) = "'#{value.to_s.gsub("'", "'\\\\''")}'"

          def bare_snapshot_name(snapshot)
            names = Dispatch.read_attr(snapshot, :names)
            fallback = Dispatch.read_attr(snapshot, :snapshotId, :snapshot_id)
            full = (names.is_a?(Array) && !names.empty? ? names.first : fallback).to_s
            without_tag = full.include?(':') ? full[0...full.rindex(':')] : full
            without_tag.include?('/') ? without_tag[(without_tag.rindex('/') + 1)..] : without_tag
          end

          def to_iso(value)
            return nil if value.nil? || value == ''

            time = value.is_a?(Time) ? value : Time.parse(value.to_s)
            time.utc.iso8601(3)
          rescue ArgumentError
            nil
          end

          def to_core_status(state) = state.to_s == 'paused' ? 'sleeping' : 'running'
        end

        # Shared helpers for duck-typed SDK/client dispatch and normalization.
        module Dispatch
          module_function

          def shell_quote(value) = Formatters.shell_quote(value)
          def bare_snapshot_name(snapshot) = Formatters.bare_snapshot_name(snapshot)
          def to_iso(value) = Formatters.to_iso(value)
          def to_core_status(state) = Formatters.to_core_status(state)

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

          def not_found?(client_ref, error)
            if supports?(client_ref, :is_not_found?, :is_not_found, :isNotFound) &&
               invoke(client_ref, %i[is_not_found? is_not_found isNotFound], error)
              return true
            end

            error.is_a?(SandboxNotFoundError) ||
              (error.respond_to?(:name) && error.name.to_s == 'SandboxNotFoundError')
          end

          def extract_command_result(error)
            res = error.respond_to?(:result) ? error.result : nil
            code = res ? read_attr(res, :exitCode, :exit_code) : nil
            return nil unless code.is_a?(Numeric)

            { stdout: read_attr(res, :stdout).to_s, stderr: read_attr(res, :stderr).to_s, exitCode: code }
          end
        end
      end
    end
  end
end
