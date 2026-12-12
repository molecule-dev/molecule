# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/sms/twilio'
require_relative '../lib/molecule/providers/sms/vonage'

class SmsProvidersTest < Minitest::Test
  Response = Struct.new(:body)
  CONFIG = { account_sid: 'account', auth_token: 'auth', api_key: 'sample', api_secret: 'secret',
             default_from: 'demo' }.freeze
  TWILIO = 'https://api.twilio.com/2010-04-01/Accounts/account/Messages'
  METHODS = { 'send' => :send, 'sendBulk' => :send_bulk, 'getStatus' => :get_status }.freeze
  raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node', File.join(__dir__, 'reference/sms.mjs'),
                                      unsetenv_others: true)
  raise error unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_twilio = exercise(:twilio, Molecule::Providers::Sms::Twilio)
  def test_vonage = exercise(:vonage, Molecule::Providers::Sms::Vonage)

  def exercise(name, klass)
    @calls = []
    REF[name][:samples].each do |sample|
      config = CONFIG.dup
      config[snake(sample[:missing])] = '' if sample[:missing]
      provider = klass.new(http: method(name), **config)
      assert_equal sample.slice(:error, :value), replay(provider, sample)
    end
    assert_equal REF[name][:calls], @calls
  end

  def snake(key)
    key.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }.to_sym
  end

  def replay(provider, sample)
    args = sample[:args]
    options = args[2]
    options[:scheduledAt] = Time.iso8601(options[:scheduledAt]) if options&.key?(:scheduledAt)
    { value: provider.public_send(METHODS.fetch(sample[:method]), *args) }
  rescue RuntimeError => e
    { error: e.message }
  end

  def twilio(method, url, headers:, form:)
    assert_equal({ 'Authorization' => "Basic #{Base64.strict_encode64('account:auth')}" }, headers)
    return status_response(url) if method == :get

    assert_equal :post, method
    assert_equal "#{TWILIO}.json", url
    params = form.transform_keys(To: :to, From: :from, Body: :body, SendAt: :sendAt, ScheduleType: :scheduleType,
                                 StatusCallback: :statusCallback)
    @calls << ['send', params]
    raise 'offline' if form[:To] == 'error'

    Response.new(JSON.generate(sid: 'id', to: form[:To], status: form[:To]))
  end

  def status_response(url)
    id = url.delete_prefix("#{TWILIO}/").delete_suffix('.json')
    @calls << ['get', id]
    error = 'invalid' if id == 'failed'
    Response.new(JSON.generate(sid: id, status: id, error_message: error, date_updated: '2027-01-02T03:04:05.321Z'))
  end

  def vonage(method, url, json:)
    assert_equal :post, method
    assert_equal 'https://rest.nexmo.com/sms/json', url
    assert_equal CONFIG.slice(:api_key, :api_secret), json.slice(:api_key, :api_secret)
    @calls << ['send', json.except(:api_key, :api_secret).transform_keys('status-report-req': :statusReportReq)]
    Response.new(JSON.generate(messages: [vonage_message(json[:to])]))
  end

  def vonage_message(to)
    case to
    when 'error' then { 'error-text': 'unsupported', status: '1' }
    when 'failed' then { status: '1' }
    else { 'message-id': 'id', to:, status: '0' }
    end
  end
end
