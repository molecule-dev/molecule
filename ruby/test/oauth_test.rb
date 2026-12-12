# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'
require_relative '../lib/molecule/providers/oauth/profiles'
require_relative '../lib/molecule/providers/oauth/openid'

# Normalization of the published TypeScript declarations for comparison with Ruby types.
module OAuthDeclarations
  private

  def declarations
    raw, status = Open3.capture2('node', File.join(__dir__, 'reference/oauth-types.mjs'))
    assert status.success?
    JSON.parse(raw, symbolize_names: true)
  end

  def expected_fields
    names = { String => 'string', Hash => 'Record<string, unknown>', [TrueClass, FalseClass] => 'boolean' }
    Molecule::OAuth::USER_FIELDS.to_h do |name, type|
      [name, [names.fetch(type), !Molecule::OAuth::REQUIRED.include?(name)]]
    end
  end

  def check_signature(types)
    verifier = '(code: string, codeVerifier?: string, redirectUri?: string) => Promise<OAuthUserProps | null>'
    assert_equal verifier, types.fetch(:OAuthVerifier)
    assert_equal '(params: OAuthAuthorizeUrlParams) => string | null', types.fetch(:OAuthAuthorizeUrlBuilder)
    assert_equal %i[req opt opt], Molecule::Providers::OAuth::GitHub.new.method(:verify).parameters.map(&:first)
    assert_equal %i[keyreq key key key], Molecule::Providers::OAuth::GitHub.new.method(:get_authorize_url).parameters.map(&:first)
  end
end

class OAuthTest < Minitest::Test
  include OAuthDeclarations

  OAuth = Molecule::Providers::OAuth
  raw, _, status = Open3.capture3('node', File.join(__dir__, 'reference/oauth.mjs'))
  raise 'Published OAuth providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  CALLBACK = 'https://app.example/callback?test=1'
  PROOF = { state: 'value +/&', redirect_uri: CALLBACK, code_challenge: 'example/sum' }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, **options) = respond_to_call(url, options)
  def post(url, body, **options) = respond_to_call(url, body, options)

  def respond_to_call(*args)
    @calls << args
    value = @queue.shift
    raise value if value.is_a?(Exception)
    if value.is_a?(Hash) && value[:httpError]
      raise Molecule::HTTP::Error.new('provider error', request: {}, response: value[:httpError])
    end

    { data: value }
  end

  def test_interface
    types = declarations
    assert_equal expected_fields, types.fetch(:OAuthUserProps)
    assert_equal %i[serverName verify getAuthorizeUrl], types.fetch(:OAuthProviderConfig).keys
    assert_equal %i[redirectUri state codeChallenge codeChallengeMethod], types.fetch(:OAuthAuthorizeUrlParams).keys
    check_signature(types)
    check_flow
  end

  def test_registration
    Molecule::Providers.install(REF.keys.map { |key| "@molecule/api-oauth-#{key}" })
    REF.each_key { |key| assert_equal key.to_s, Molecule::Bond.get(:oauth, key.to_s).server_name }
  end

  def test_facebook = exercise(OAuth::Facebook)
  def test_twitter = exercise(OAuth::Twitter)
  def test_github = exercise(OAuth::GitHub)
  def test_gitlab = exercise(OAuth::GitLab)
  def test_discord = exercise(OAuth::Discord)
  def test_slack = exercise(OAuth::Slack)
  def test_linkedin = exercise(OAuth::LinkedIn)

  private

  def check_flow
    ref = REF.fetch(:github)
    Molecule::OAuth.register(OAuth::GitHub.new(env: ref.fetch(:env).transform_keys(&:to_s)))
    assert_equal ref[:urls][1], Molecule::OAuth.authorize('github', **PROOF)
    verify_profile(ref[:tests].first)
  end

  def verify_profile(test)
    @calls = []
    @queue = test[:answers].dup
    assert_equal test[:value], Molecule::OAuth.verify('github', *test[:args])
    check_invalid(test[:value])
  end

  def check_invalid(profile)
    profile.each_key { |key| refute Molecule::OAuth.valid?(profile.merge(key => nil)) }
    Molecule::OAuth::REQUIRED.each { |key| refute Molecule::OAuth.valid?(profile.except(key)) }
  end

  def exercise(klass)
    provider = klass.new(env: {})
    reference = REF.fetch(provider.server_name.to_sym)
    missing = provider.get_authorize_url(**PROOF)
    provider = klass.new(env: reference.fetch(:env).transform_keys(&:to_s))
    assert_equal reference.fetch(:urls), [missing, *urls(provider)]
    reference.fetch(:tests).each { |test| compare(provider, test) }
    redaction(provider)
  end

  def urls(provider)
    [PROOF, { state: 'abc' }, PROOF.merge(code_challenge_method: 'plain'), { state: '  ' }].map do |params|
      provider.get_authorize_url(**params)
    rescue ArgumentError => e
      e.message
    end
  end

  def compare(provider, test)
    @queue = test.fetch(:answers).dup
    @calls = []
    actual = verify(provider, test.fetch(:args))
    assert_equal test.fetch(:calls), JSON.parse(JSON.generate(@calls), symbolize_names: true)
    assert_equal [test.fetch(:value)], [actual]
  end

  def verify(provider, args)
    provider.verify(*args)
  rescue OAuth::Error => e
    e.message
  end

  def redaction(provider)
    @calls = []
    @queue = [{ access_token: 'synthetic-token' }, RuntimeError.new('synthetic-token sample+%26+fixture code%2Fvalue')]
    error = assert_raises(OAuth::Error) { provider.verify('code/value') }
    assert_equal '[REDACTED] [REDACTED] [REDACTED]', error.message
    assert_nil error.cause
  end
end
