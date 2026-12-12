# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'tmpdir'
require 'securerandom'
require 'net/http'
require_relative '../../lib/molecule/utilities/smtp'
require_relative '../../lib/molecule/providers/sendmail'

# The sendmail tests use a private executable. SMTP is delivered only to the loopback Mailpit process.
module MailFixture
  CAPTURE = <<~'SH'
    #!/bin/sh
    printf '%s\n' "$@" > "$0.args"
    cat > "$0.mail"
    case "$*" in *fail@example.test*) exit 7;; esac
  SH

  def self.capture(dir)
    path = File.join(dir, 'capture')
    File.write(path, CAPTURE, perm: 0o700)
    path
  end

  def self.reference
    Dir.mktmpdir do |dir|
      options = { capture: capture(dir), subject: "ruby#{SecureRandom.hex(10)}",
                  port: ENV.fetch('SMTP_PORT', '1025').to_i }
      script = File.join(__dir__, '../reference/smtp.mjs')
      output, status = Open3.capture2('node', script, stdin_data: JSON.generate(options))
      raise 'Published mail transports unavailable' unless status.success?

      JSON.parse(output, symbolize_names: true)
    end
  end

  def mailpit(subject)
    port = ENV.fetch('MAILPIT_PORT', '8025')
    route = "/api/v1/search?query=#{subject}"
    40.times do
      body = Net::HTTP.start('127.0.0.1', port.to_i, nil) { |http| http.get(route).body }
      matches = JSON.parse(body)['messages'].select { |mail| mail['Subject'] == subject }
      return matches if matches.size >= 2

      sleep 0.1
    end
    flunk 'Mailpit did not receive both the npm and Ruby messages'
  end
end

class SmtpTest < Minitest::Test
  include MailFixture

  REF = MailFixture.reference
  CONFIG = REF[:options].first.first.freeze
  API = Molecule::Smtp

  def test_options
    REF[:options].each { |config, expected| assert_equal expected, API.transport_options(config) }
    REF[:invalid].each do |config, expected|
      assert_equal(expected, error { API.connect(config) })
    end
  end

  def test_smtp
    client = API.connect(CONFIG)
    client.verify
    result = client.send_mail(**REF[:message])
    assert_equal REF[:sent], summarize(result)
    client.disconnect
    client.disconnect
    assert_equal(REF[:failures].last, error { client.verify })
    verify_attachments
  end

  def verify_attachments
    assert_equal([1, 1], mailpit(REF[:message][:subject]).map { |mail| mail['Attachments'] })
  end

  def test_redaction
    secret = SecureRandom.hex(24)
    transport = failing_transport(secret)
    auth = { user: 'fixture', pass: secret }
    client = API.connect(CONFIG.merge(auth:), transport:)
    assert_equal(REF[:failures].first, error { client.verify })
    assert_equal(REF[:failures][1], error { client.send_mail(**REF[:message]) })
  end

  def test_sendmail
    Dir.mktmpdir do |dir|
      path = MailFixture.capture(dir)
      client = Molecule::Providers::Sendmail.new(path:)
      assert_equal REF[:delivered], summarize(client.send_mail(**REF[:message]))
      assert_equal REF[:args], File.readlines("#{path}.args", chomp: true)
      verify_contents(Mail.read("#{path}.mail"))
      verify_failures(client)
    end
  end

  private

  def error(&)
    exception = assert_raises(API::Error, &)
    assert_nil exception.cause
    [exception.code, exception.message]
  end

  def summarize(result)
    response = result[:response]
    [!result[:messageId].empty?, response.start_with?('250') ? '250' : response, result[:accepted], result[:rejected]]
  end

  def verify_contents(mail)
    assert_equal REF[:message][:subject], mail.subject
    assert_equal 'note', mail.attachments.first.decoded
    assert_nil mail.bcc
    assert_equal ['reply@example.test'], mail.reply_to
  end

  def verify_failures(client)
    errors = ['-invalid@example.test', 'fail@example.test'].map do |to|
      result = assert_raises(Molecule::Providers::Sendmail::DeliveryError) do
        client.send_mail(**REF[:message], to:)
      end
      [nil, result.message]
    end
    assert_equal REF[:errors], errors
  end

  def failing_transport(secret)
    fake = Object.new
    fake.define_singleton_method(:verify) do
      raise Net::SMTPAuthenticationError, Net::SMTP::Response.new('535', secret)
    end
    fake.define_singleton_method(:send_mail) { |_| raise "failed #{secret} #{Base64.strict_encode64(secret)}" }
    fake
  end
end
