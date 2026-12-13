# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require_relative '../lib/molecule'
require_relative '../lib/molecule/providers'

module CaptureAxiom
  def self.capture_axiom
    capture = lambda do |_url, body, *_args|
      @axiom = JSON.parse(body)
      Struct.new(:code, :body).new('200', '{}')
    end
    adapter = Molecule::Providers::Axiom.new(transport: capture)
    adapter.track(name: 'clicked', user_id: 'sample')
    adapter.flush
    adapter.shutdown
    @axiom
  end
end

# In-memory HTTP response used by email and environment transports.
ProviderResponse = Struct.new(:body) do
  def code = 202

  def [](header)
    'mail' if header == 'X-Message-Id'
  end
end

class ProvidersTest < Minitest::Test
  P = Molecule::Providers
  Response = ProviderResponse

  def setup
    @requests = []
    @http = lambda do |method, url, **options|
      @requests << [method, url, options]
      Response.new('{"id":"mail","APP_NAME":"demo"}')
    end
    @before = ENV.to_h
  end

  def teardown
    ENV.replace(@before)
    Molecule::Bond.reset
  end

  def test_encryption_swap
    ENV['ENCRYPTION_KEY'] = SecureRandom.hex(32)
    P.install(%w[@molecule/api-encryption-aes])
    ciphertext = Molecule::Bond.require(:encryption).encrypt('message', 'context')
    P.install(%w[@molecule/api-encryption-webcrypto])
    provider = Molecule::Bond.require(:encryption)
    assert_instance_of P::WebCrypto, provider
    assert_equal 'message', provider.decrypt(ciphertext, 'context')
  ensure
    Molecule::Bond.unexpect_bond(:encryption)
  end

  def test_password_migration
    P.install(%w[@molecule/api-password-bcrypt])
    digest = Molecule::Bond.require(:password).hash_password('migration', 4)
    P.install(%w[@molecule/api-password-scrypt])
    adapter = Molecule::Bond.require(:password)
    assert_instance_of Molecule::Scrypt, adapter
    assert adapter.matches?(digest, 'migration')
    refute adapter.matches?(digest, 'wrong')
  end

  def test_memory_cache
    P.install(%w[@molecule/api-cache-memory])
    cache = Molecule::Bond.require(:cache)
    cache.set('key', false, ttl: 30)
    assert_equal false, cache.get('key')
    assert cache.delete('key')
    refute cache.has?('key')
  end

  def test_secrets
    ENV['DOPPLER_TOKEN'] = SecureRandom.hex
    provider = P::Doppler.new(http: @http)
    assert_equal 'demo', provider.get('APP_NAME')
    assert_equal({ 'missing' => nil }, provider.get_many(['missing']))
    assert_equal 1, @requests.size
    assert_equal :get, @requests.first.first
  end

  def test_email
    setup_email
    [P::SendGrid, P::Mailgun].each do |transport|
      result = deliver(transport.new(http: @http))
      assert_equal ['to@example.test'], result.fetch(:accepted)
      assert_equal 'mail', result.fetch(:messageId)
    end
    assert_equal 'Test', @requests.first.last.dig(:json, :subject)
    assert_equal 'Hello', @requests.last.last.dig(:form, :text)
  end

  def test_injection
    Dir.mktmpdir do |dir|
      Dir.chdir(dir) { check_injection }
    end
  end

  def check_injection
    P.install(%w[@molecule/api-emails-capture @molecule/api-secrets-env])
    capture = Molecule::Bond.require(:email)
    assert_equal deliver(capture).fetch(:messageId), capture.messages.pop(true).fetch(:id)
    environment = Molecule::Bond.require(:secrets)
    environment.set('CONTRACT_KEY', 'sample')
    assert_equal 'sample', environment.get('CONTRACT_KEY')
    environment.delete('CONTRACT_KEY')
    assert_nil environment.get('CONTRACT_KEY')
  end

  def test_analytics
    %w[MIXPANEL_TOKEN POSTHOG_API_KEY AXIOM_TOKEN AXIOM_DATASET].each { |key| ENV[key] = SecureRandom.hex }
    P::Mixpanel.new(http: @http).track(name: 'clicked', user_id: 'sample')
    @axiom = CaptureAxiom.capture_axiom
    client = P::PostHog.create_client(test_mode: true)
    P::PostHog.new(client:).track(name: 'clicked', user_id: 'sample')
    check_analytics(client.dequeue_last_message)
  end

  private

  def setup_email
    ENV['MAILGUN_DOMAIN'] = 'example.test'
    ENV['MAILGUN_API_KEY'] = ENV['SENDGRID_API_KEY'] = SecureRandom.hex
  end

  def check_analytics(event)
    assert_equal 'sample', @requests[0].last.dig(:json, 0, :properties, :distinct_id)
    assert_equal 'clicked', event.fetch(:event)
    assert_equal 'clicked', @axiom.fetch('event')
  end

  def deliver(transport)
    transport.send_mail(from: 'from@example.test', to: 'to@example.test', subject: 'Test', text: 'Hello')
  end
end
