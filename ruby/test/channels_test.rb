# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/channels/discord'
require_relative '../lib/molecule/providers/channels/messenger'
require_relative '../lib/molecule/providers/channels/slack'
require_relative '../lib/molecule/providers/channels/telegram'
require_relative '../lib/molecule/providers/channels/whatsapp'

# Shared mock transports and timestamp normalization helpers for channel parity tests.
module ChannelTestHarness
  ENV_KEYS = %w[
    CHANNEL_DISCORD_BOT_TOKEN CHANNEL_DISCORD_PUBLIC_KEY CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN
    CHANNEL_MESSENGER_APP_SECRET SLACK_BOT_TOKEN SLACK_SIGNING_SECRET CHANNEL_TELEGRAM_BOT_TOKEN
    CHANNEL_TELEGRAM_WEBHOOK_SECRET CHANNEL_WHATSAPP_ACCESS_TOKEN CHANNEL_WHATSAPP_PHONE_NUMBER_ID
    CHANNEL_WHATSAPP_APP_SECRET
  ].freeze

  FakeSlackError = Class.new(StandardError) do
    attr_reader :code, :status_code

    def initialize(message, code: nil, status_code: nil)
      @code = code
      @status_code = status_code
      super(message)
    end
  end

  def normalize_value(value, fixed_time)
    out = value.dup
    %i[deliveredAt receivedAt].each do |key|
      next unless out.key?(key)

      assert_instance_of Time, out[key]
      out[key] = fixed_time ? out[key].utc.iso8601(3) : '<now>'
    end
    JSON.parse(JSON.generate(out), symbolize_names: true)
  end

  def normalize_expected(outcome, fixed_time)
    return outcome unless outcome[:value] && !fixed_time

    copy = outcome.dup
    val = copy[:value].dup
    %i[deliveredAt receivedAt].each { |key| val[key] = '<now>' if val.key?(key) }
    copy.merge(value: val)
  end

  def build_rest_mock(spec, calls)
    Object.new.tap do |rest|
      rest.define_singleton_method(:post) do |route, body:|
        calls << { route:, body: }
        JSON.parse(spec[:reply][:raw], symbolize_names: true)
      end
    end
  end

  def build_slack_client(spec, calls)
    harness = self
    chat = Object.new
    chat.define_singleton_method(:post_message) do |args|
      calls << { args: }
      harness.raise_slack_spec(spec[:reply][:throwSpec])
      JSON.parse(spec[:reply][:raw], symbolize_names: true)
    end
    Struct.new(:chat).new(chat)
  end

  def raise_slack_spec(err)
    return unless err
    raise err[:message] if err[:code].nil? && err[:statusCode].nil?

    raise FakeSlackError.new(err[:message], code: err[:code], status_code: err[:statusCode])
  end
end

class ChannelsTest < Minitest::Test
  include ChannelTestHarness

  C = Molecule::Providers::Channels
  raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                      File.join(__dir__, 'reference/channels.mjs'), unsetenv_others: true)
  raise error unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    @before = ENV.to_h
    ENV_KEYS.each { |key| ENV.delete(key) }
    Molecule::HTTP.client = self
  end

  def teardown
    ENV.replace(@before)
    Molecule::Bond.reset
  end

  def post(url, body, headers:, **)
    @calls << { url:, headers: headers.transform_keys(&:to_sym),
                body: JSON.parse(JSON.generate(body), symbolize_names: true) }
    reply = @reply || {}
    raise 'network down' if reply[:throwError]

    status = reply[:status] || 200
    data = reply[:raw] || '{}'
    return { status:, data: } if status.between?(200, 299)

    raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response: { status:, data: })
  end

  def test_channel_discord = exercise(:discord, C::Discord)
  def test_channel_messenger = exercise(:messenger, C::Messenger)

  def test_channel_slack
    exercise(:slack, C::Slack)
    @calls = []
    @reply = { status: 200, raw: '{"ok":true,"ts":"1700000000.000100"}' }
    res = C::Slack.new(botToken: 'xoxb-http').send_message('C1', { kind: 'text', text: 'via http' })
    assert_equal '1700000000.000100', res[:messageId]
    assert_equal 'https://slack.com/api/chat.postMessage', @calls.first[:url]
  end

  def test_channel_telegram = exercise(:telegram, C::Telegram)
  def test_channel_whatsapp = exercise(:whatsapp, C::WhatsApp)

  private

  def exercise(key, klass)
    data = REF.fetch(key)
    provider = klass.new(**data.fetch(:config))
    assert_equal data.fetch(:name), provider.name
    assert_equal data.fetch(:features), provider.list_supported_features
    run_channel_cases(klass, provider, data)
  end

  def run_channel_cases(klass, provider, data)
    data.fetch(:send).each { |spec| check_send(klass, data[:config], spec) }
    data.fetch(:verify).each { |spec| check_verify(klass, data[:config], spec) }
    data.fetch(:inbound).each { |spec| check_inbound(provider, spec) }
  end

  def check_send(klass, default_cfg, spec)
    @calls = []
    @reply = spec[:reply]
    provider = build_provider(klass, spec.key?(:config) ? spec[:config] : default_cfg, spec)
    actual = capture_send(provider, spec)
    assert_equal spec[:calls], @calls
    assert_equal normalize_expected(spec[:outcome], spec[:fixedTime]), actual
  end

  def build_provider(klass, config, spec)
    extra = {}
    extra[:rest] = build_rest_mock(spec, @calls) if spec[:useRest]
    extra[:webClient] = build_slack_client(spec, @calls) if spec[:useWebClient]
    klass.new(**config, **extra)
  end

  def capture_send(provider, spec)
    { value: normalize_value(provider.send_message(spec[:to], spec[:message]), spec[:fixedTime]) }
  rescue StandardError => e
    { error: e.message }
  end

  def check_verify(klass, default_cfg, spec)
    cfg = spec.key?(:config) ? spec[:config] : default_cfg
    body = spec[:binary] ? spec[:body].b : spec[:body]
    headers = spec[:headers].transform_keys(&:to_s)
    assert_equal spec[:expected], klass.new(**cfg).verify_webhook_signature(headers, body)
  end

  def check_inbound(provider, spec)
    actual = begin
      { value: normalize_value(provider.parse_inbound(spec[:payload]), spec[:fixedTime]) }
    rescue StandardError => e
      { error: e.message }
    end
    assert_equal normalize_expected(spec[:outcome], spec[:fixedTime]), actual
  end
end
