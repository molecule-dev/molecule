# frozen_string_literal: true

require 'minitest/autorun'
require 'securerandom'
require_relative '../lib/molecule/providers/chat'

class ChatTest < Minitest::Test
  RESPONSE = Struct.new(:body)

  Molecule::Providers::Chat::VENDORS.each_key do |vendor|
    define_method("test_#{vendor}") do
      key = SecureRandom.hex
      provider = Molecule::Providers::Chat.new(vendor, http: method(:respond), api_key: key)
      events = provider.chat(messages: [{ role: 'user', content: 'hello' }], temperature: 0.3).to_a
      assert_equal "Bearer #{key}", @headers.fetch('Authorization')
      assert_equal 'hello', @body.dig(:messages, 0, :content)
      assert_equal 0.3, @body.fetch(:temperature)
      assert_equal(%w[thinking text tool_use done], events.map { |event| event.fetch(:type) })
      assert_equal({ 'q' => 'weather' }, events[2].fetch(:input))
      assert_equal({ inputTokens: 10, outputTokens: 4 }, events.last.fetch(:usage))
    end
  end

  def test_system_and_token_budget
    provider = Molecule::Providers::Chat.new('openai', http: method(:respond), api_key: SecureRandom.hex)
    messages = [{ role: 'user', content: 'hello' }].freeze
    provider.chat(messages:, system: 'Translate', maxTokens: 1234).to_a
    assert_equal [{ role: 'system', content: 'Translate' }, *messages], @body[:messages]
    assert_equal 1234, @body[:max_tokens]
  end

  def test_image_blocks
    provider = Molecule::Providers::Chat.new('openai', http: method(:respond), api_key: SecureRandom.hex)
    image = { type: 'image', data: 'AA==', mediaType: 'image/png' }.freeze
    text = { type: 'text', text: 'Read this' }
    provider.chat(messages: [{ role: 'user', content: [image, text].freeze }]).to_a
    url = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }
    assert_equal [url, text], @body.dig(:messages, 0, :content)
  end

  private

  def respond(method, url, headers:, json:)
    assert_equal :post, method
    assert_match(%r{\Ahttps://.+/chat/completions\z}, url)
    @headers = headers
    @body = json
    tool = { id: 'tool', function: { name: 'search', arguments: '{"q":"weather"}' } }
    message = { reasoning_content: 'thinking', content: 'sample', tool_calls: [tool] }
    RESPONSE.new(JSON.generate(choices: [{ message: }], usage: { prompt_tokens: 10, completion_tokens: 4 }))
  end
end
