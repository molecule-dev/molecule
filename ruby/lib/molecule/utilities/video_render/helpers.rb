# frozen_string_literal: true

module Molecule
  module Utilities
    module VideoRender
      # Shared key-lookup and numeric formatting utilities.
      module Helpers
        module_function

        def fetch(hash, key, default = nil)
          return default unless hash.is_a?(Hash)
          return hash[key] if hash.key?(key)

          alt = key.is_a?(Symbol) ? key.to_s : key.to_sym
          hash.key?(alt) ? hash[alt] : default
        end

        def format_number(value)
          return value.to_i.to_s if value.is_a?(Float) && value.finite? && value == value.to_i

          value.to_s
        end

        def normalize_number(value)
          return value.to_i if value.is_a?(Float) && value.finite? && value == value.to_i

          value
        end

        def finite_number?(value)
          value.is_a?(Numeric) && value.finite?
        end

        def integral?(value)
          value.is_a?(Integer) || (value.is_a?(Float) && value.finite? && value == value.to_i)
        end
      end
    end
  end
end
