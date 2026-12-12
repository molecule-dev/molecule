# frozen_string_literal: true

require 'time'

module Molecule
  module I18n
    # Translation-only use does not load native locale formatters.
    module Formatting
      UNITS = { 'year' => 31_536_000, 'quarter' => 7_776_000, 'month' => 2_592_000, 'week' => 604_800,
                'day' => 86_400, 'hour' => 3600, 'minute' => 60, 'second' => 1 }.freeze
      STYLES = { 'full' => 0, 'long' => 1, 'medium' => 2, 'short' => 3, nil => -1 }.freeze
      NUMBERS = { 'decimal' => 1, 'currency' => 2, 'percent' => 3 }.freeze
      AUTO = %w[year month day hour minute second].freeze

      def format_number(value, **options)
        return '' unless value.is_a?(Numeric) && value.finite?

        style = NUMBERS.fetch(options.fetch(:style, 'decimal'))
        native.number(locale, value, style, options)
      end

      def format_date(value, **options)
        millis = timestamp(value)
        return 'Invalid Date' unless millis
        return format_relative_time(millis) if options[:relative]

        date = native.date(locale, millis, STYLES.fetch(options[:dateStyle]), STYLES.fetch(options[:timeStyle]))
        date.tr("\u202f", ' ')
      end

      def format_relative_time(value, unit: nil, now: Time.now)
        millis = timestamp(value)
        return 'Invalid Date' unless millis

        diff = (millis - timestamp(now)) / 1000.0
        diff = rounded(diff) unless unit || precise?
        unit = unit ? unit.delete_suffix('s') : automatic_unit(diff)
        relative_amount(diff, unit)
      end

      def relative_amount(diff, unit)
        amount = rounded(diff / UNITS.fetch(unit).to_f)
        native.relative(locale, amount, UNITS.keys.index(unit))
      end

      def format_list(values, type: 'conjunction')
        native.list(locale, values, type)
      rescue ArgumentError, KeyError
        raise if precise?

        values.join(', ')
      end

      private

      def precise? = false
      def rounded(value) = (value + 0.5).floor
      def automatic_unit(diff) = AUTO.find { |unit| diff.abs >= UNITS.fetch(unit) } || 'second'

      def native
        require_relative 'icu'
        ICU
      end

      def timestamp(value)
        case value
        when Numeric then value if value.finite?
        when Time, Date then value.to_time.to_f * 1000
        when String then Time.parse(value).to_f * 1000
        end
      rescue ArgumentError, RangeError
        nil
      end
    end
  end
end
