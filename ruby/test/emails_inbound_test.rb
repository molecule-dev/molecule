# frozen_string_literal: true

require 'base64'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/emails_inbound/agentmail'
require_relative '../lib/molecule/providers/emails_inbound/mailgun'
require_relative '../lib/molecule/providers/emails_inbound/ses'

Molecule::Bond.unexpect_bond(:email)

# Shared ENV isolation, error capture, and HTTP/transport stubbing for inbound-email tests.
module EmailsInboundHarness
  ENV_KEYS = %w[
    AGENTMAIL_API_KEY AGENTMAIL_WEBHOOK_SECRET AGENTMAIL_INBOX_ID AGENTMAIL_BASE_URL
    AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS MAILGUN_API_KEY MAILGUN_WEBHOOK_SIGNING_KEY
    MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS AWS_SES_INBOUND_TOPIC_ARN AWS_SES_INBOUND_ACCOUNT_ID
  ].freeze

  def with_env(vars)
    ENV_KEYS.each { |key| ENV.delete(key) }
    (vars || {}).each { |key, val| ENV[key.to_s] = val.to_s unless val.nil? }
    yield
  ensure
    ENV.replace(@before)
  end

  def capture_outcome
    { value: normalize_email(yield) }
  rescue Molecule::Secrets::NotConfigured => e
    { error: { message: e.message, statusCode: e.status_code, errorKey: e.error_key } }
  rescue Molecule::Providers::EmailsInbound::AgentMail::ApiError => e
    { error: { message: e.message, statusCode: e.status_code, code: e.code,
               errorName: e.error_name, fix: e.fix, retryAfterSeconds: e.retry_after_seconds }.compact }
  rescue StandardError => e
    { error: { message: e.message } }
  end

  def normalize_email(val)
    return val unless val.is_a?(Hash)

    out = val.dup
    out[:receivedAt] = out[:receivedAt].utc.iso8601(3) if out[:receivedAt].is_a?(Time)
    JSON.parse(JSON.generate(out), symbolize_names: true)
  end

  def bind_mail_transport(message_id, sent)
    transport = Object.new
    transport.define_singleton_method(:send_mail) do |**msg|
      sent << EmailsInboundHarness.record_sent_mail(msg)
      { accepted: [msg[:to]], rejected: [], messageId: message_id }
    end
    Molecule::Emails.transport = transport
  end

  def self.record_sent_mail(msg)
    record = msg.dup
    if record[:attachments]
      record[:attachments] = record[:attachments].map do |att|
        att.merge(content: Base64.strict_encode64(att[:content]))
      end
    end
    JSON.parse(JSON.generate(record), symbolize_names: true)
  end

  def stub_http_get(url, headers: nil, **)
    entry = { url:, method: 'GET' }
    entry[:headers] = headers.transform_keys(&:to_sym) if headers && !headers.empty?
    @calls << entry
    reply = @replies.shift || { status: 200, raw: '{}' }
    finish_http(reply)
  end

  def stub_http_post(url, body, headers: {}, **)
    parsed_body = body.nil? ? nil : JSON.parse(JSON.generate(body), symbolize_names: true)
    @calls << { url:, method: 'POST', headers: headers.transform_keys(&:to_sym), body: parsed_body }
    reply = @replies.shift || { status: 200, raw: '{}' }
    finish_http(reply)
  end

  def finish_http(reply)
    status = reply[:status] || 200
    response = { status:, data: reply[:raw] || '', headers: (reply[:headers] || {}).transform_keys(&:to_s) }
    return response if status.between?(200, 299)

    raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response:)
  end

  def prepare_ses_verify(provider, spec)
    provider.reset_signing_cert_cache
    @calls = []
    @replies = [{ status: spec[:certStatus], raw: spec[:certBody] }]
  end
end

class EmailsInboundTest < Minitest::Test
  include EmailsInboundHarness

  E = Molecule::Providers::EmailsInbound
  raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                      File.join(__dir__, 'reference/emails_inbound.mjs'), unsetenv_others: true)
  raise error unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    @before = ENV.to_h
    Molecule::HTTP.client = self
  end

  def teardown
    ENV.replace(@before)
    Molecule::Bond.reset
  end

  def get(url, **) = stub_http_get(url, **)
  def post(url, body, **) = stub_http_post(url, body, **)

  def test_emails_inbound_agentmail
    data = REF.fetch(:agentmail)
    provider = E::AgentMail.new
    assert_equal data.fetch(:supportsReply), provider.supports_reply
    data.fetch(:verify).each { |spec| check_verify(provider, spec) }
    data.fetch(:parse).each { |spec| check_agentmail_parse(provider, spec) }
    data.fetch(:reply).each { |spec| check_agentmail_reply(provider, spec) }
  end

  def test_emails_inbound_mailgun
    data = REF.fetch(:mailgun)
    provider = E::Mailgun.new
    assert_equal data.fetch(:supportsReply), provider.supports_reply
    data.fetch(:verify).each { |spec| check_verify(provider, spec) }
    data.fetch(:parse).each { |spec| check_simple_parse(provider, spec) }
    data.fetch(:reply).each { |spec| check_bond_reply(provider, spec, 'reply-mg-1') }
  end

  def test_emails_inbound_ses
    data = REF.fetch(:ses)
    provider = E::Ses.new
    assert_equal data.fetch(:supportsReply), provider.supports_reply
    check_ses_urls_and_signatures(provider, data)
    data.fetch(:parse).each { |spec| check_simple_parse(provider, spec) }
    data.fetch(:reply).each { |spec| check_bond_reply(provider, spec, 'reply-ses-1') }
  end

  private

  def check_ses_urls_and_signatures(provider, data)
    data.fetch(:certUrlCases).each do |item|
      assert_equal item[:expected], provider.allowed_signing_cert_url?(item[:url])
    end
    data.fetch(:verify).each { |spec| check_ses_verify(provider, spec) }
    check_ses_cert_cache(provider, data.fetch(:verify).first)
  end

  def check_verify(provider, spec)
    body = spec[:binary] ? spec[:body].b : spec[:body]
    headers = (spec[:headers] || {}).transform_keys(&:to_s)
    actual = with_env(spec[:env]) { capture_outcome { provider.verify_signature(headers, body) } }
    assert_equal spec[:outcome], actual
  end

  def check_agentmail_parse(provider, spec)
    @calls = []
    @replies = spec[:replies].dup
    provider.reset_inbox_memo
    actual = with_env(spec[:env]) { capture_outcome { provider.parse_webhook_payload({}, spec[:body]) } }
    assert_equal spec[:calls], @calls
    assert_equal spec[:outcome], actual
  end

  def check_agentmail_reply(provider, spec)
    provider.reset_inbox_memo
    preload_agentmail(provider, spec) if spec[:preload]
    @calls = []
    @replies = [spec[:response]]
    actual = with_env(spec[:env]) { capture_outcome { provider.reply_to(spec[:email], spec[:reply]) } }
    assert_equal spec[:calls], @calls
    assert_equal spec[:outcome], actual
  end

  def preload_agentmail(provider, spec)
    min = { event_type: 'message.received', message: { inbox_id: 'inbox_abc', message_id: spec[:email][:id],
                                                       from: spec[:email][:from], to: spec[:email][:to], text: 'hi' } }
    provider.parse_webhook_payload({}, min)
  end

  def check_simple_parse(provider, spec)
    actual = capture_outcome { provider.parse_webhook_payload({}, spec[:body]) }
    assert_equal spec[:outcome], actual
  end

  def check_ses_verify(provider, spec)
    prepare_ses_verify(provider, spec)
    body = spec[:binary] ? spec[:body].b : spec[:body]
    actual = with_env(spec[:env]) { capture_outcome { provider.verify_signature({}, body) } }
    assert_equal(spec[:fetches], @calls.map { |call| call[:url] })
    assert_equal spec[:outcome], actual
  end

  def check_ses_cert_cache(provider, spec)
    prepare_ses_verify(provider, spec)
    with_env(spec[:env]) { 2.times { assert provider.verify_signature({}, spec[:body]) } }
    assert_equal 1, @calls.size
  end

  def check_bond_reply(provider, spec, message_id)
    sent = []
    bind_mail_transport(message_id, sent)
    actual = capture_outcome { provider.reply_to(spec[:email], spec[:reply]) }
    assert_equal spec[:sent], sent
    assert_equal spec[:outcome], actual
  end
end
