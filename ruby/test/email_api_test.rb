# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/email'

class EmailApiTest < Minitest::Test
  P = Molecule::Providers
  raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                      File.join(__dir__, 'reference/email-api.mjs'), unsetenv_others: true)
  raise error unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  Reply = Struct.new(:code) do
    def [](name)
      'receipt' if name == 'X-Message-Id'
    end
  end

  def setup
    @before = ENV.to_h
    ENV['RESEND_FROM'] = ' default@example.org '
    ENV['RESEND_BASE_URL'] = 'https://resend.invalid///'
    ENV['SENDGRID_BASE_URL'] = 'https://sendgrid.invalid'
    ENV['SENDGRID_API_KEY'] = 'SG.fixture'
    ENV['RESEND_API_KEY'] = 'fixture'
    Molecule::HTTP.client = self
  end

  def teardown
    ENV.replace(@before)
    Molecule::Bond.reset
  end

  def test_sendgrid = exercise(:sendgrid, P::SendGrid.new(http: method(:sendgrid)))
  def test_resend = exercise(:resend, P::Resend.new)

  def post(url, body, headers:, redirect:, **)
    @request = { url:, method: 'POST', headers: headers.transform_keys(&:to_sym), body:, redirect: }
    return { status: 202, data: '{"id":"receipt"}' } if @status == 202

    raw = @status == 422 ? '{"name":"validation","message":"bad payload","statusCode":422}' : 'bad gateway'
    raise Molecule::HTTP::Error.new('failure', request: {}, response: { status: @status, data: raw })
  end

  def sendgrid(method, url, headers:, json:)
    @request = { url:, method: method.upcase.to_s, body: json, redirect: 0 }
    assert_equal 'Bearer SG.fixture', headers['Authorization']
    raise P::HTTP::ResponseError.new('rejected', status: @status) if @status >= 400

    Reply.new(@status)
  end

  private

  def exercise(name, provider)
    cases = REF.fetch(name)
    cases.each_with_index do |sample, index|
      prepare(name, sample, index - cases.size)
      result = replay(provider, sample.fetch(:message))
      assert_equal sample.slice(:value, :error), result, "#{name} #{index}"
      assert_equal [sample[:call]], [@request], "#{name} #{index}"
    end
  end

  def prepare(name, sample, index)
    @request = nil
    @status = sample[:status]
    ENV['SENDGRID_TEST_MODE'] = sample[:test].to_s
    ENV.delete('RESEND_FROM') if index == -2
    ENV.delete("#{name.upcase}_API_KEY") if index == -1
  end

  def replay(provider, message)
    { value: provider.send_mail(**message) }
  rescue Molecule::Secrets::NotConfigured => e
    { error: { message: e.message, errorKey: e.error_key } }
  rescue P::Resend::ApiError => e
    { error: { message: e.message, status: e.status, code: e.code }.compact }
  rescue P::HTTP::ResponseError => e
    { error: { message: e.message, code: e.status } }
  rescue TypeError, RuntimeError => e
    { error: { message: e.message } }
  end
end
