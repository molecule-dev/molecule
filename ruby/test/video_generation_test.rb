# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/video_generation/kandinsky'
require_relative '../lib/molecule/providers/video_generation/ltx'
require_relative '../lib/molecule/providers/video_generation/minimax'
require_relative 'reference/media_form'

# Parity helpers for Kandinsky, LTX and MiniMax video generation providers.
module VideoGenerationHelpers
  private

  def compare_video(klass, trace)
    @trace = trace
    @calls = []
    provider = klass.new(**trace.fetch(:config))
    actual = trace.fetch(:ops).map { |method, arg| execute_op(provider, method, arg) }
    assert_equal trace.fetch(:calls), @calls
    assert_equal trace.fetch(:outcomes), actual
  end

  def execute_op(provider, method, arg)
    ruby_method = method.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    { result: project_result(provider.public_send(ruby_method, arg)) }
  rescue Molecule::Providers::VideoGeneration::VideoError => e
    { error: e.message, status: e.status, code: e.code }.compact
  rescue Molecule::Secrets::NotConfigured => e
    { error: e.message, statusCode: e.status_code, errorKey: e.error_key }
  rescue StandardError => e
    { error: e.message }
  end

  def project_result(res)
    return res unless res.is_a?(Hash) && res.dig(:result, :data)

    res.merge(result: res[:result].merge(data: res[:result][:data].bytes))
  end

  def exchange(verb, url, body, opts)
    status_code, payload = @trace.fetch(:replies).fetch(@calls.length)
    headers = opts.fetch(:headers, {}).transform_keys { |key| key.to_s.downcase.to_sym }
    decoded = decode_wire_body(body, headers)
    @calls << [url, verb, headers, decoded]
    raise IOError, 'network down' if status_code.zero?

    { status: status_code, data: serialize_payload(payload), headers: {} }
  end

  def decode_wire_body(body, headers)
    return nil if body.nil?
    return decode_form(body, headers.delete(:'content-type')) if multipart?(body, headers)
    return body.bytes if binary_body?(body)

    JSON.parse(JSON.generate(body), symbolize_names: true)
  end

  def binary_body?(body) = body.is_a?(String) && body.encoding == Encoding::BINARY

  def multipart?(body, headers)
    body.is_a?(String) && headers[:'content-type'].to_s.start_with?('multipart/form-data')
  end

  def serialize_payload(payload)
    return payload.pack('C*') if payload.is_a?(Array)
    return payload if payload.is_a?(String)

    JSON.generate(payload)
  end
end

# Parity tests for kandinsky, ltx and minimax video generation providers.
class VideoGenerationTest < Minitest::Test
  include MediaForm
  include VideoGenerationHelpers

  Video = Molecule::Providers::VideoGeneration
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/video_generation.mjs'))
  raise 'Published video generation providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, **opts) = exchange('GET', url, nil, opts)
  def post(url, body = nil, **opts) = exchange('POST', url, body, opts)
  def put(url, body = nil, **opts) = exchange('PUT', url, body, opts)

  def test_kandinsky
    REF.fetch(:kandinsky).each { |trace| compare_video(Video::Kandinsky, trace) }
  end

  def test_ltx
    REF.fetch(:ltx).each { |trace| compare_video(Video::Ltx, trace) }
  end

  def test_minimax
    REF.fetch(:minimax).each { |trace| compare_video(Video::Minimax, trace) }
  end
end
