# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/translations/llm'

class LlmTranslationTest < Minitest::Test
  Translator = Molecule::Providers::Translations::Llm

  def test_translation
    raw, status = Open3.capture2('node', File.join(__dir__, 'reference/translation-llm.mjs'))
    assert_predicate status, :success?
    ref = JSON.parse(raw, symbolize_names: true)
    assert_equal ref[:languages], Translator.new.get_supported_languages
    ref[:cases].each { |item| compare(item) }
  end

  def chat(**request)
    @calls << request
    reply = @replies.fetch(@calls.size - 1)
    return [reply] if reply.is_a?(Hash)

    content = reply.is_a?(String) ? reply : JSON.generate(translations: reply)
    [{ type: 'text', content: content[0, 4] }, { type: 'thinking', content: 'ignored' },
     { type: 'text', content: content[4..].to_s }]
  end

  private

  def compare(item)
    @calls = []
    @replies = item[:replies]
    provider = Translator.new(**item[:config], ai: self)
    assert_equal item[:outcome], translate(provider, item[:params])
    assert_equal item[:calls], @calls
    usage = provider.get_usage
    assert_equal item[:count], usage[:characterCount]
    assert_equal item[:unlimited], usage[:characterLimit] == Float::INFINITY
  end

  def translate(provider, params)
    provider.translate(params)
  rescue Translator::ModelError => e
    { message: e.message, errorKey: e.error_key }
  end
end
