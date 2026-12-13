# frozen_string_literal: true

module Molecule
  module Providers
    # Numeric durations use seconds. Unitless strings use milliseconds as in jsonwebtoken.
    module Durations
      UNITS = {
        0.001 => %w[ms msec msecs millisecond milliseconds],
        1 => %w[s sec secs second seconds], 60 => %w[m min mins minute minutes],
        3600 => %w[h hr hrs hour hours], 86_400 => %w[d day days],
        604_800 => %w[w week weeks], 31_557_600 => %w[y yr yrs year years]
      }.flat_map { |seconds, names| names.map { |name| [name, seconds] } }.to_h.freeze

      private

      def seconds(value, field)
        return value if value.is_a?(Numeric)

        parts = /\A(-?(?:\d+|\d*\.\d+)) *([a-z]+)?\z/i.match(value) if value.is_a?(String) && value.size <= 100
        unit = UNITS[(parts[2] || 'ms').downcase] if parts
        unless unit
          raise ArgumentError,
                %("#{field}" should be a number of seconds or string representing a timespan eg: "1d", "20h", 60)
        end

        (parts[1].to_f * unit).floor
      end

      def validate_max_age(value)
        return if nonempty?(value) || (value.is_a?(Numeric) && value.finite?)

        raise TypeError, 'JWT maxAge must be a finite number or a non-empty duration.'
      end

      def validate_timestamp(value, field)
        return if value.is_a?(Integer) || (value.is_a?(String) && !value.empty?)

        raise ArgumentError, %("#{field}" should be a number of seconds or string representing a timespan)
      end
    end
  end
end
