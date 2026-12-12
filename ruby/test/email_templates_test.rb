# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/email'

class EmailTemplatesTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/email-templates.mjs'))
  raise 'Published templates unavailable' unless status.success?

  REF = JSON.parse(output)

  def setup
    require_relative '../lib/molecule/email_templates'
  end

  def teardown
    Molecule::EmailTemplates.clear_registry
    Molecule::Bond.unexpect_bond(:email)
    Molecule::Bond.reset
  end

  def test_registry
    assert_equal REF.fetch('defaults'), Molecule::EmailTemplates.list_templates
    Molecule::EmailTemplates.register_templates(REF.values_at('custom', 'plain'))
    assert_equal REF.fetch('list'), Molecule::EmailTemplates.list_templates
    assert_equal REF.fetch('custom'), Molecule::EmailTemplates.get_template('custom')
    Molecule::EmailTemplates.clear_registry
    assert_equal REF.fetch('cleared'), Molecule::EmailTemplates.list_templates
    assert_nil Molecule::EmailTemplates.get_template('custom')
  end

  def test_render
    Molecule::EmailTemplates.list_templates.each_with_index do |template, index|
      result = Molecule::EmailTemplates.render_template(template, REF.fetch('variables'))
      assert_equal REF.fetch('rendered')[index], result.transform_keys(&:to_s)
    end
  end

  def test_html
    REF.fetch('cases').each_with_index do |vars, index|
      result = Molecule::EmailTemplates.render_template(REF.fetch('custom'), vars)
      assert_equal REF.fetch('html')[index], result.transform_keys(&:to_s)
    end
  end

  def test_translation
    before = Molecule::I18n.provider?
    fallback = Molecule::I18n.t('x', { foo: 'Y' }, default: '{{ foo }} {{ no }}')
    assert_equal REF.fetch('fallback'), [before, fallback, Molecule::I18n.provider?]
  end

  def test_catalog
    translate
    provider = Molecule::I18n.provider
    provider.locale = 'zh-TW'
    trace = [provider.locale, Molecule::I18n.t('hello'), Molecule::I18n.t('nested.child'),
             Molecule::I18n.t('nested.child', {}, locale: 'fr'),
             provider.exists?('s'), provider.locales]
    assert_equal REF.fetch('trace'), JSON.parse(JSON.generate(trace))
  end

  def test_send
    translate
    Molecule::EmailTemplates.register_templates(REF.values_at('custom', 'plain'))
    transport = Object.new
    transport.define_singleton_method(:send_mail) { |**message| { message: } }
    Molecule::Emails.transport = transport
    check_delivery('custom', 'sent')
    check_delivery(REF['plain']['key'], 'simple')
  end

  def test_missing
    error = assert_raises(ArgumentError) { Molecule::EmailTemplates.send_template('custom', **options) }
    assert_equal REF.fetch('unknown'), error.message
  end

  def test_capture
    translate
    Molecule::EmailTemplates.register_template(REF.fetch('custom'))
    capture = Molecule::Providers::Capture.new
    Molecule::Emails.transport = capture
    result = Molecule::EmailTemplates.send_template('custom', **options)
    message = capture.messages.pop(true)
    assert_equal result[:messageId], message.delete(:id)
    assert_equal REF.fetch('sent')['message'], message.transform_keys(&:to_s)
  end

  private

  def options = REF.fetch('options').transform_keys(&:to_sym)

  def check_delivery(key, expected)
    assert_equal REF.fetch(expected), JSON.parse(JSON.generate(Molecule::EmailTemplates.send_template(key, **options)))
  end

  def translate
    Molecule::I18n.provider.add_translations('en', { nested: { child: 'en' }, s: 'Hello {{value}}' })
    Molecule::I18n.provider.add_translations('fr', { child: 'z' }, 'nested')
    Molecule::I18n.provider.add_translations('fr', { 'nested.child' => 'flat', s: 'Salut {{value}}' })
    Molecule::I18n.register_locale_module(zhTW: { hello: '您好' }, skip: {}, more: [1])
  end
end
