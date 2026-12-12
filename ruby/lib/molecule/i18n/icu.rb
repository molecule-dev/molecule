# frozen_string_literal: true

require_relative 'bindings'

module Molecule
  module I18n
    # ICU formatters are scoped to one call and released even when conversion raises.
    module ICU
      def self.plural(locale, count)
        with_formatter(:uplrules, locale) do |fmt|
          render { |*args| uplrules_select(fmt, count, *args) }
        end
      end

      LIST_TYPES = { 'conjunction' => 0, 'disjunction' => 1, 'unit' => 2 }.freeze

      def self.list(locale, values, type)
        return '' if values.empty?

        strings = values.map { |value| Fiddle::Pointer[value.encode('UTF-16LE')] }
        format_strings(locale, strings, LIST_TYPES.fetch(type))
      end

      def self.format_strings(locale, strings, type)
        pointers = strings.map(&:to_i).pack('J*')
        lengths = strings.map { |pointer| pointer.size / 2 }.pack('i!*')
        with_formatter(:ulistfmt, locale, type, 0) do |fmt|
          render { |*args| ulistfmt_format(fmt, pointers, lengths, strings.size, *args) }
        end
      end

      def self.relative(locale, amount, unit)
        with_formatter(:ureldatefmt, locale, nil, 0, 256) do |fmt|
          render { |*args| ureldatefmt_format(fmt, amount, unit, *args) }
        end
      end

      def self.numeric_pattern(locale)
        with_formatter(:udatpg, locale) do |fmt|
          skeleton = 'yMd'.encode('UTF-16LE')
          render { |*args| udatpg_getBestPattern(fmt, skeleton, 3, *args) }.encode('UTF-16LE')
        end
      end

      def self.date(locale, time, date_style, time_style)
        pattern = numeric_pattern(locale) if date_style == -1 && time_style == -1
        date_style = time_style = -2 if pattern
        with_formatter(:udat, time_style, date_style, locale, nil, 0, pattern, pattern.to_s.bytesize / 2) do |fmt|
          render { |buf, size, status| udat_format(fmt, time, buf, size, nil, status) }
        end
      end

      def self.number(locale, value, style, settings)
        with_formatter(:unum, style, nil, 0, locale, nil) do |fmt|
          currency(fmt, settings[:currency]) if style == 2
          attributes(fmt, settings)
          render { |buf, size, status| unum_formatDouble(fmt, value, buf, size, nil, status) }
        end
      end

      def self.currency(fmt, code)
        raise ArgumentError, 'Currency code is required' unless /\A[A-Za-z]{3}\z/.match?(code.to_s)

        status = [0].pack('i!')
        unum_setTextAttribute(fmt, 5, code.upcase.encode('UTF-16LE'), 3, status)
        check(status)
      end

      def self.attributes(fmt, settings)
        unum_setAttribute(fmt, 11, 6) # UNUM_ROUND_HALFUP
        unum_setAttribute(fmt, 22, -2) unless settings.key?(:useGrouping)
        unum_setAttribute(fmt, 1, 0) if settings[:useGrouping] == false
        unum_setAttribute(fmt, 6, settings[:maximumFractionDigits]) if settings[:maximumFractionDigits]
        unum_setAttribute(fmt, 7, settings[:minimumFractionDigits]) if settings[:minimumFractionDigits]
      end
    end
  end
end
