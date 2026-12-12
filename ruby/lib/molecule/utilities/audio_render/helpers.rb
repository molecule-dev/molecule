# frozen_string_literal: true

module Molecule
  module Utilities
    module AudioRender
      # Shared key-lookup, numeric formatting, and type predicates.
      module Helpers
        module_function

        def fetch(hash, key, default = nil)
          return default unless hash.is_a?(Hash)
          return hash[key] if hash.key?(key)

          alt = key.is_a?(Symbol) ? key.to_s : key.to_sym
          hash.key?(alt) ? hash[alt] : default
        end

        def present_key?(hash, key)
          return false unless hash.is_a?(Hash)

          alt = key.is_a?(Symbol) ? key.to_s : key.to_sym
          hash.key?(key) || hash.key?(alt)
        end

        def format_number(value)
          return value.to_i.to_s if value.is_a?(Float) && value.finite? && value == value.to_i

          value.to_s
        end

        def finite_number?(value)
          value.is_a?(Numeric) && value.finite?
        end

        def non_negative_finite?(value)
          finite_number?(value) && value >= 0
        end

        def plain_object?(value)
          value.is_a?(Hash)
        end

        def optional_number?(value)
          value.nil? || finite_number?(value)
        end

        def optional_string?(value)
          value.nil? || value.is_a?(String)
        end

        def optional_bool?(value)
          value.nil? || value.equal?(true) || value.equal?(false)
        end
      end
    end
  end
end
