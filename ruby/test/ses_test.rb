# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'aws-sdk-sesv2'
require_relative '../lib/molecule/providers/emails/ses'

class SesTest < Minitest::Test
  def test_ses
    raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                        File.join(__dir__, 'reference/ses.mjs'), unsetenv_others: true)
    assert status.success?, error
    JSON.parse(raw, symbolize_names: true).each { |sample| compare(sample) }
  end

  def compare(sample)
    @client = Aws::SESV2::Client.new(region: 'us-east-1', stub_responses: true, retry_limit: 0)
    @client.stub_responses(:send_email, reply(sample[:mode]))
    provider = Molecule::Providers::Ses.new(client: @client)
    assert_equal sample.slice(:error, :value), replay(provider, sample[:message]), sample[:mode]
    assert_equal [sample[:request]], [request], sample[:mode]
  end

  def request
    data = @client.api_requests.first&.fetch(:params)
    return unless data

    raw = data.dig(:content, :raw, :data)
    raw = raw.read if raw.respond_to?(:read)
    assert_includes raw, 'Subject: Plain'
    { from: data[:from_email_address], to: data.dig(:destination, :to_addresses), bcc: raw.match?(/^bcc:/i) }
  end

  def replay(provider, message)
    { value: provider.send_mail(**message) }
  rescue Molecule::Secrets::NotConfigured => e
    assert_nil e.cause
    { error: { message: e.message, status: e.status_code, errorKey: e.error_key } }
  rescue RuntimeError => e
    assert_nil e.cause
    { error: { message: e.message } }
  end

  def reply(mode)
    case mode
    when 'error' then RuntimeError.new('sensitive')
    when 'credentials' then Aws::Errors::MissingCredentialsError.new
    when 'http' then { status_code: 403, headers: {}, body: '{"message":"sensitive"}' }
    when 'missing' then { message_id: '' }
    when 'custom' then { message_id: 'id@other.invalid' }
    else { message_id: 'receipt' }
    end
  end
end
