# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'
require_relative 'reference/media_form'

class ImageProvidersTest < Minitest::Test
  include MediaForm

  Images = Molecule::Providers::Images
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/image-providers.mjs'))
  raise 'Published image providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_openai
    REF.fetch(:openai).each { |trace| compare_images(Images::OpenAI, trace) }
  end

  def test_omni
    REF.fetch(:omni).each { |trace| compare_images(Images::Omni, trace) }
    REF.fetch(:prompts).each { |text, value| assert_equal value, Images::OmniModel.transparent_prompt(text) }
  end

  def test_minimax
    REF.fetch(:minimax).each { |trace| compare_images(Images::MiniMax, trace) }
  end

  def test_stability
    REF.fetch(:stability).each { |trace| compare_images(Images::Stability, trace) }
  end

  def post(url, body, **opts)
    status, payload = @trace.fetch(:replies).fetch(@calls.length)
    headers = opts.fetch(:headers).transform_keys(&:to_sym)
    body = decode_form(body, headers.delete(:'content-type')) if body.is_a?(String)
    @calls << [url, 'POST', headers, body]
    response(status, payload)
  end

  private

  def response(status, payload)
    type = payload.is_a?(Array) ? 'image/png' : 'application/json'
    headers = { 'retry-after' => '0', 'content-type' => type, 'x-seed' => '23' }
    data = case payload
           when Array then payload.pack('C*')
           when String then payload
           else JSON.generate(payload)
           end
    { status:, statusText: 'test', data:, headers: }
  end

  def compare_images(klass, trace)
    @trace = trace
    @calls = []
    actual = execute_request(klass, trace)
    assert_equal trace.fetch(:calls), @calls
    assert_equal trace.slice(:error, :result, :status, :code), actual
  end

  def encode_images(result)
    result.fetch(:images).each { |item| item[:data] = item[:data].bytes if item[:data] }
  end

  def execute_request(klass, trace)
    provider = klass.new(**trace.fetch(:config), sleeper: ->(seconds) { assert_equal 0, seconds })
    method = trace.fetch(:method).gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    result = provider.public_send(method, trace.fetch(:arg))
    encode_images(result)
    { result: }
  rescue Images::ImageError => e
    { error: e.message, status: e.status, code: e.code }.compact
  rescue RuntimeError => e
    { error: e.message }
  end
end
