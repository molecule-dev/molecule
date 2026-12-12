# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'
require_relative 'reference/hosted'

class HostedTextTest < Minitest::Test
  include HostedReference

  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted-text.mjs'))
  raise 'Published hosted text providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  FACTORIES = Hosted::TEXT_FACTORIES
  PREFIX = ''
  INPUT = :args

  def post(url, body, headers:, timeout:, **options)
    assert_equal 'text', options[:responseType]
    assert_equal @timeout, timeout
    assert_equal 8192, options.dig(:response_limits, :error)
    data = @row[:responses].fetch(@calls.size)
    @calls << [url, 'POST', headers.transform_keys(&:to_sym), body, options[:redirect]]
    { status: @row[:status], headers: { 'retry-after' => '1.4' }, data: }
  end

  def outcome(provider, method, args)
    args = args.map do |item|
      item.is_a?(Hash) && item[:data] ? item.merge(data: item[:data].pack('C*')) : item
    end
    operation = { 'embedQuery' => :embed_query, 'embedDocuments' => :embed_documents }.fetch(method, method)
    { result: provider.public_send(operation, *args) }
  rescue Hosted::ServiceError => e
    delay = e.retry_after_seconds if e.is_a?(Hosted::BrokerError)
    { message: e.message, status: e.status, errorKey: e.error_key, retryAfterSeconds: delay }.compact
  end

  def test_embeddings = verify('ai-embeddings', Hosted::Embeddings, 60_000)
  def test_summarization = verify('ai-summarization', Hosted::Summarization, 60_000)
  def test_ocr = verify('ocr', Hosted::Ocr, 60_000)
  def test_document_text = verify('document-text', Hosted::DocumentText, 60_000)
end
