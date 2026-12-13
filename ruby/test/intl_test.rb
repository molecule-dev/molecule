# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'json'
require_relative '../lib/molecule/providers/i18n_simple'

class IntlTest < Minitest::Test
  I18n = Molecule::I18n
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/intl.mjs'))
  raise 'Published locale formatters unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  NOW = REF.fetch(:now)

  def teardown
    Molecule::Bond.reset
  end

  def test_long_list
    assert_equal REF[:formatted], I18n.format_list(REF[:longList])
  end

  def test_core = exercise(:core, I18n::Simple.new)
  def test_simple = exercise(:simple, Molecule::Providers::I18nSimple.new)

  private

  def exercise(key, provider)
    I18n.provider = @provider = provider
    configure
    assert_equal REF[key][:locales], JSON.parse(JSON.generate(provider.locales), symbolize_names: true)
    REF[key][:tests].each { |test| compare(test) }
    assert_equal '', I18n.format_number(Float::NAN)
    assert_equal 'Invalid Date', I18n.format_date('invalid')
  end

  def configure
    I18n.add_translations('en', REF.fetch(:phrases))
    I18n.add_locale(code: 'ar', name: 'Arabic', direction: 'rtl')
    I18n.add_translations('ar', { hello: 'يا {{name}}' }, 'greetings')
    I18n.add_translations('ar', { bye: 'Bye' }, 'greetings')
  end

  def compare(test)
    code = test[:code]
    I18n.add_locale(code:, name: code) unless %w[en ar].include?(code)
    I18n.locale = code
    assert_equal test[:fields], fields, code
    assert_equal test[:plurals], plurals(code), code
    compare_formats(test, code)
  end

  def compare_formats(test, code)
    assert_equal test[:numbers], numbers, code
    assert_equal test[:dates], dates, code
    assert_equal test[:times], times, code
    assert_equal test[:lists], lists, code
  end

  def fields
    [@provider.direction, @provider.exists?('fallback'), I18n.t('fallback', { name: 'Sam' }),
     I18n.t('greetings.hello', { name: 'Amal' }), I18n.t('nested.value'),
     I18n.t('missing', default: '{{count}}!', count: 2)]
  end

  def plurals(code)
    REF[:counts].map { |count| [I18n.plural_form(count, code), I18n.t('item', count:)] }
  end

  def numbers = REF[:numbers].map { |opts| I18n.format_number(1234.125, **opts) }
  def dates = REF[:dates].map { |opts| I18n.format_date(NOW, **opts) }
  def lists = REF[:lists].map { |type| I18n.format_list(%w[a b c], type:) }
  def times = REF[:diffs].map { |diff, unit| I18n.format_relative_time(NOW + diff, unit:, now: NOW) }
end
