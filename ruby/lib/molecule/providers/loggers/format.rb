# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module Loggers
      # Shared console-style variadic formatting and error serialization for logger bonds.
      module Format
        module_function

        def mergeable?(value) = value.is_a?(Hash) || value.is_a?(Exception)

        def serialize_error(error)
          { type: error.class.name, message: error.message, stack: format_stack(error) }
        end

        def format_stack(error)
          header = "#{error.class.name}: #{error.message}"
          lines = error.backtrace
          return header if lines.nil? || lines.empty?

          "#{header}\n    #{lines.join("\n    ")}"
        end

        def format_args(args)
          return '' if args.empty?

          args.map { |arg| format_one(arg) }.join(' ')
        end

        def format_one(value)
          case value
          when String then value
          when Exception then format_stack(value)
          when Hash, Array then JSON.generate(value)
          when nil then 'null'
          else value.to_s
          end
        end

        def serialize_error_keys(hash)
          hash.each_with_object({}) do |(key, val), out|
            out[key] = %w[err error].include?(key.to_s) && val.is_a?(Exception) ? serialize_error(val) : val
          end
        end
      end
    end
  end
end
