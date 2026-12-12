# frozen_string_literal: true

require_relative '../../lib/molecule/interfaces/ai'
require_relative '../../lib/molecule/providers/structured/ocr'
require_relative '../../lib/molecule/providers/structured/rag'
require_relative '../../lib/molecule/providers/vector/memory'
require_relative '../../lib/molecule/utilities/semantic_search'

# Use the actual memory vector store with the same deterministic embeddings as the npm harness.
class GroundingFixture
  API = Molecule::Providers::Structured

  def initialize
    Molecule::Ai.register('fixture', self)
    Molecule::Ai.provider = self
    Molecule::AiEmbeddings.provider = self
    Molecule::AiVectorStore.provider = Molecule::Providers::Vector::Memory.new
  end

  def embed_query(text) = text == 'red' ? [1, 0] : [0, 1]
  def embed_documents(texts) = texts.map { |text| embed_query(text) }

  def embed(input:, model:)
    raise ArgumentError unless model == 'embedding'

    { embeddings: embed_documents(Array(input)) }
  end

  def chat(**request)
    @calls << request
    return [{ type: 'error', message: 'private', errorKey: 'ai.noQuota' }] unless @reply

    [{ type: 'text', content: @reply[0, 3] }, { type: 'thinking', content: 'ignored' },
     { type: 'text', content: @reply[3..].to_s }, { type: 'usage', usage: { inputTokens: 9, outputTokens: 4 } }]
  end

  def replay(item)
    @calls = []
    @reply = item[:reply]
    { calls: @calls, outcome: invoke(item) }
  end

  def invoke(item)
    return recognize(item) if item[:size]

    method = item[:method]
    raise ArgumentError unless %w[query ingest remove].include?(method)

    API::Rag.new.public_send(method, item[:input])
  rescue API::ModelError => e
    { error: e.message, errorKey: e.error_key }
  rescue RuntimeError => e
    { error: e.message }
  end

  def recognize(item)
    data = ("\xff".b * (item[:size] + 4)).byteslice(2, item[:size])
    data.setbyte(0, 0)
    provider = API::Ocr.new(**item[:config], ai: self)
    provider.recognize({ data:, mimeType: 'image/png' }, item[:options])
  end
end

adapter = GroundingFixture.new
puts JSON.generate(JSON.parse($stdin.read, symbolize_names: true).map { |item| adapter.replay(item) })
