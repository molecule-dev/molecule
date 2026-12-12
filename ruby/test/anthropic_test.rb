# frozen_string_literal: true

require 'minitest/autorun'
require 'securerandom'
require_relative '../lib/molecule/providers/anthropic'

class AnthropicTest < Minitest::Test
  def transport
    lambda do |_method, _url, **options|
      @payload = options.fetch(:json)
      response = { content: [{ type: 'text', text: 'sample' }], usage: { input_tokens: 4, output_tokens: 2 } }
      Struct.new(:body).new(JSON.generate(response))
    end
  end

  def test_image_blocks
    provider = Molecule::Providers::Anthropic.new(http: transport, api_key: SecureRandom.hex)
    image = { type: 'image', data: 'AA==', mediaType: 'image/png' }.freeze
    provider.chat(messages: [{ role: 'user', content: [image].freeze }], maxTokens: 1024).to_a
    source = { type: 'base64', data: 'AA==', media_type: 'image/png' }
    assert_equal [{ type: 'image', source: }], @payload.dig(:messages, 0, :content)
    assert_equal 1024, @payload[:max_tokens]
  end

  def test_chat
    provider = Molecule::Providers::Anthropic.new(http: transport, api_key: SecureRandom.hex)
    messages = [{ role: 'system', content: 'brief' }, { role: 'user', content: 'example' }]
    events = provider.chat(messages:, max_tokens: 40).to_a
    assert_equal [{ type: 'text', content: 'sample' }, { type: 'done', usage: { inputTokens: 4, outputTokens: 2 } }],
                 events
    assert_equal({ system: 'brief', model: 'claude-opus-5-5', messages: [messages.last], max_tokens: 40 }, @payload)
  end
end
