# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class HostedAiTest < Minitest::Test
  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted-ai.mjs'))
  raise 'Published hosted AI providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def post(url, body, headers:, timeout:, **options)
    assert_equal 'text', options[:responseType]
    assert_equal 'error', options[:redirect]
    assert_equal @timeout, timeout
    @calls << [url, 'POST', headers.transform_keys(&:to_sym), body]
    response = { status: @row[:status], data: @row[:text] }
    return response if response[:status] == 200

    raise Molecule::HTTP::Error.new('failure', request: {}, response:)
  end

  def outcome(provider, method, input)
    input = input.merge(audio: input[:audio].pack('C*')) if method == 'transcribe'
    result = provider.public_send(method, input)
    result[:audio] = result[:audio].bytes if method == 'synthesize'
    { result: }
  rescue Hosted::ServiceError => e
    { message: e.message, status: e.status, errorKey: e.error_key }.compact
  end

  def verify(kind, klass, timeout)
    @timeout = timeout
    verify_factory(kind, klass)
    compare(kind, klass)
  end

  def verify_factory(kind, klass)
    slot, factory = Hosted::AI_FACTORIES.fetch("ai-#{kind}-molecule")
    assert_equal :"ai-#{kind}", slot
    assert_instance_of klass, factory.call
  end

  def compare(kind, klass)
    REF.fetch(kind.to_sym).each do |row|
      @calls = []
      @row = row
      provider = klass.new(**row[:settings])
      assert_equal row[:outcome], outcome(provider, row[:method], row[:input])
      assert_equal row[:calls], @calls
    end
  end

  def test_speech = verify('speech', Hosted::Speech, 120_000)
  def test_image_generation = verify('image-generation', Hosted::ImageGeneration, 120_000)
  def test_decisions = verify('decisions', Hosted::Decisions, 30_000)
end
