# frozen_string_literal: true

module Molecule
  module Providers
    class Axiom
      # Avoid dropping an entire log record for a recursive property.
      module Serializer
        def self.dump(value)
          JSON.generate(convert(value, {}.compare_by_identity))
        end

        def self.container?(value) = [Hash, Array, Exception].any? { |kind| value.is_a?(kind) }

        def self.convert(value, seen)
          return value unless container?(value)
          return '[Circular]' if seen.key?(value)

          seen[value] = true
          return value.map { |item| convert(item, seen) } if value.is_a?(Array)
          return value.transform_values { |v| convert(v, seen) } if value.is_a?(Hash)

          exception(value, seen)
        end

        def self.exception(value, seen)
          { name: value.class.name, message: value.message, stack: value.backtrace&.join("\n"),
            cause: convert(value.cause, seen) }.compact
        end
      end
    end
  end
end
