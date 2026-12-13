# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/chat'
require_relative '../lib/molecule/providers/anthropic'
require_relative '../lib/molecule/providers/ai/google'

class AiChatProvidersTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/ai_chat_providers.mjs'))
  raise 'Published AI chat providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  %w[openai anthropic xai alibaba deepseek moonshot zhipu minimax google local].each do |vendor|
    define_method("test_#{vendor}") do
      REF.fetch(vendor.to_sym).each { |trace| compare_vendor(vendor, trace) }
      verify_deepseek_image_tokens if vendor == 'deepseek'
    end
  end

  def post(url, body, **opts)
    status, payload, extra = @trace.fetch(:replies).fetch(@calls.length)
    headers = opts.fetch(:headers).transform_keys { |k| k.to_s.downcase.to_sym }
    @calls << { url:, method: 'POST', headers:, body: JSON.parse(JSON.generate(body), symbolize_names: true) }
    build_response(status, payload, extra || {})
  end

  private

  def build_response(status, payload, extra)
    data = payload.is_a?(String) ? payload : JSON.generate(payload)
    is_sse = payload.is_a?(String) && payload.include?('data:')
    headers = { 'content-type' => is_sse ? 'text/event-stream' : 'application/json',
                'retry-after' => '0' }.merge(extra.transform_keys(&:to_s))
    { status:, statusText: 'test', data:, headers: }
  end

  def compare_vendor(vendor, trace)
    @trace = trace
    @calls = []
    actual = execute_vendor(vendor, trace)
    assert_equal normalize_calls(trace.fetch(:calls)), normalize_calls(@calls)
    assert_equal normalize_outcome(trace.slice(:error, :events)), normalize_outcome(actual)
  end

  def execute_vendor(vendor, trace)
    provider = build_provider(vendor, trace.fetch(:config))
    events = provider.chat(trace.fetch(:params)).to_a
    { events: JSON.parse(JSON.generate(events), symbolize_names: true) }
  rescue StandardError => e
    { error: e.message }
  end

  def build_provider(vendor, config)
    sleeper = ->(_sec) {}
    case vendor
    when 'anthropic' then Molecule::Providers::Anthropic.new(sleeper:, **config)
    when 'google' then Molecule::Providers::Ai::Google.new(sleeper:, **config)
    else Molecule::Providers::Chat.new(vendor, sleeper:, **config)
    end
  end

  def normalize_calls(calls)
    calls.map do |call|
      hdrs = call[:headers]
      { url: call[:url], method: call[:method], body: call[:body],
        auth: hdrs[:authorization] || hdrs[:'x-api-key'] || hdrs[:'x-goog-api-key'] }
    end
  end

  def normalize_outcome(outcome)
    return outcome unless outcome[:events]

    { events: outcome[:events].map { |evt| strip_volatile(evt) } }
  end

  def strip_volatile(evt)
    copy = evt.dup
    copy[:id] = '<id>' if copy[:type] == 'tool_use' && copy[:id].to_s.start_with?('call_', 'fc_', 'gem_')
    copy
  end

  def verify_deepseek_image_tokens
    REF.fetch(:deepseekImageTokens).each do |row|
      provider = Molecule::Providers::Chat.new('deepseek', apiKey: 'test-key', baseUrl: row[:baseUrl],
                                                           defaultModel: row[:model])
      assert_equal row[:result], provider.estimate_image_input_tokens(row[:image])
    end
  end
end
