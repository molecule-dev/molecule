# frozen_string_literal: true

require_relative '../i18n'

module Molecule
  module Providers
    # The optional bond uses locale configuration for direction, plural categories and English fallback.
    class I18nSimple < Molecule::I18n::Simple
      def initialize(locale = 'en', locales = [])
        super(locale)
        @catalogs = {}
        @locales = {}
        locales.each { |config| add_locale(**config, translations: config.fetch(:translations, {})) }
        add_locale(code: 'en', name: 'English', direction: 'ltr', translations: {}) unless @locales.key?('en')
      end

      def add_locale(code:, **config)
        @locales[code] = { code:, **config }
        @catalogs[code] = merge({}, config[:translations] || {})
        @locales[code][:translations] = @catalogs[code] if config[:translations]
      end

      def add_translations(code, entries, namespace = nil)
        super
        @locales.fetch(code)[:translations] = @catalogs.fetch(code)
      end

      def t(key, values = nil, locale: nil, default: nil, count: nil)
        target = locale || self.locale
        category = native.plural(target, count) unless count.nil?
        text = translation(target, key, category) || default || key
        values = { count: count }.merge(values || {}) unless count.nil?
        Molecule::I18n.interpolate(text, values)
      end

      def exists?(key) = super || !lookup('en', key).nil?
      def direction(code = locale) = @locales.dig(code, :direction) || 'ltr'

      private

      def precise? = true

      def translation(target, key, category)
        translated(target, key, category) || translated('en', key, category)
      end

      def translated(code, key, category)
        return lookup(code, key) unless category

        lookup(code, "#{key}_#{category}") || lookup(code, "#{key}_other") || lookup(code, key)
      end
    end
  end
end
