# frozen_string_literal: true

require_relative 'bond'
require_relative 'i18n/formatting'
require 'date'

module Molecule
  # Translation without an installed provider leaves the registry untouched.
  module I18n
    class << self
      def provider = Bond.get(:i18n) || Bond.bond(:i18n, Simple.new)

      def provider=(instance)
        Bond.bond(:i18n, instance)
      end

      def provider? = Bond.bonded?(:i18n)

      %i[locale locale= add_locale add_translations format_number format_date format_relative_time
         format_list].each do |op|
        define_method(op) { |*args, **kwargs| provider.public_send(op, *args, **kwargs) }
      end

      def plural_form(count, locale)
        require_relative 'i18n/icu'
        ICU.plural(locale, count)
      end

      def t(key, values = nil, default: nil, **)
        current = Bond.get(:i18n)
        return current.t(key, values, default:, **) if current

        interpolate(default || key, values)
      end

      def nested_value(table, key)
        return table[key] if table[key].is_a?(String)

        found = key.split('.').reduce(table) { |node, part| node[part] if node.is_a?(Hash) }
        found if found.is_a?(String)
      end

      def interpolate(text, values)
        return text unless values

        lookup = values.transform_keys(&:to_s)
        text.gsub(/\{\{\s*(\w+)\s*\}\}/) do
          key = Regexp.last_match(1)
          stringify(lookup.fetch(key) { "{{#{key}}}" })
        end
      end

      def stringify(value)
        case value
        when nil then 'null'
        when Date, Time then value.strftime('%-m/%-d/%Y')
        when Hash then '[object Object]'
        when Array then value.join(',')
        else value.to_s
        end
      end

      def register_locale_module(exports)
        exports.each do |name, table|
          next unless table.is_a?(Hash) && table.values.first.is_a?(String)

          provider.add_translations(name.to_s == 'zhTW' ? 'zh-TW' : name.to_s, table)
        end
      end
    end

    # Catalogs support flat dotted keys and nested namespaces.
    class Simple
      include Formatting

      attr_reader :locale

      def initialize(locale = 'en')
        @locale = locale
        @catalogs = {}
        @locales = {}
        add_locale(code: locale, name: locale)
      end

      def locale=(code)
        raise ArgumentError, %(Locale "#{code}" not found) unless @catalogs.key?(code)

        @locale = code
      end

      def locales = @locales.values

      def add_locale(code:, **config)
        @locales[code] = { code:, **config }
        @catalogs[code] ||= {}
      end

      def add_translations(code, entries, namespace = nil)
        add_locale(code:, name: code) unless @locales.key?(code)
        merge(@catalogs.fetch(code), namespace.to_s.empty? ? entries : { namespace => entries })
      end

      def exists?(key) = !lookup(locale, key).nil?

      def direction(code = locale)
        %w[ar he fa ur ps sd yi].include?(code.split('-').first) ? 'rtl' : 'ltr'
      end

      def t(key, values = nil, locale: nil, default: nil, **)
        code = locale.to_s.empty? ? self.locale : locale
        I18n.interpolate(lookup(code, key) || lookup('en', key) || default || key, values)
      end

      private

      def lookup(code, key)
        table = @catalogs[code]
        return unless table

        I18n.nested_value(table, key)
      end

      def merge(target, entries)
        entries.each do |name, value|
          key = name.to_s
          next if %w[constructor prototype __proto__].include?(key)

          target[key] = value.is_a?(Hash) ? merge(child(target[key]), value) : value
        end
        target
      end

      def child(value) = value.is_a?(Hash) ? value : {}
    end
  end
end
