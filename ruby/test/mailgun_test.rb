# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/emails/mailgun'

class MailgunTest < Minitest::Test
  P = Molecule::Providers
  Reply = Struct.new(:body)

  def setup
    @before = ENV.to_h
    @provider = P::Mailgun.new(http: method(:request))
    ENV['MAILGUN_API_HOST'] = 'mail.invalid'
    ENV['MAILGUN_TIMEOUT_MS'] = '2500'
  end

  def teardown
    ENV.replace(@before)
  end

  def test_projection
    raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                        File.join(__dir__, 'reference/mailgun.mjs'), unsetenv_others: true)
    assert status.success?, error
    JSON.parse(raw, symbolize_names: true).each { |sample| compare(sample) }
  end

  def request(method, url, headers:, form:, timeout:)
    assert_equal :post, method
    assert_equal "https://mail.invalid/v3/#{ENV.fetch('MAILGUN_DOMAIN')}/messages", url
    assert_equal 2.5, timeout
    assert_equal "Basic #{Base64.strict_encode64('api:sample')}", headers['Authorization']
    check_file(form) if form.is_a?(Array)
    if %w[sandbox refused production].include?(@mode)
      raise P::HTTP::ResponseError.new('forbidden', status: 403, sandbox: @mode != 'refused')
    end

    Reply.new('{"id":"receipt","message":"Queued. Thank you."}')
  end

  def check_file(form)
    field, io, options = form.last
    assert_equal 'attachment', field
    assert_equal 'sample text', io.read
    assert_equal({ filename: 'note.txt', content_type: 'text/plain' }, options)
  end

  def compare(sample)
    configure(sample.fetch(:mode))
    message = sample.fetch(:message)
    if sample[:payload]
      payload = JSON.parse(JSON.generate(@provider.prepare(message)), symbolize_names: true)
      assert_equal sample[:payload], payload
    end
    actual = replay(message)
    normalize(sample, actual) if @mode == 'sandbox'
    assert_equal sample.slice(:error, :value), actual, @mode
  end

  def configure(mode)
    @mode = mode
    ENV['MAILGUN_API_KEY'] = mode == 'no-key' ? '' : 'sample'
    domain = mode == 'domain' ? 'sandbox1.mailgun.org' : 'example.test'
    ENV['MAILGUN_DOMAIN'] = mode == 'no-domain' ? '' : domain
    ENV['MAILGUN_TEST_MODE'] = %w[test sandbox refused].include?(mode).to_s
  end

  def normalize(sample, actual)
    [sample, actual].each do |result|
      assert_match(/\A<sandbox-\d{13}-[a-z0-9]{8}@example\.test>\z/, result[:value][:messageId])
      result[:value][:messageId] = 'sandbox'
    end
  end

  def replay(message)
    { value: @provider.send_mail(**message) }
  rescue Molecule::Secrets::NotConfigured => e
    { error: { message: e.message, errorKey: e.error_key } }
  rescue TypeError, P::HTTP::ResponseError => e
    { error: { message: e.message } }
  end
end
