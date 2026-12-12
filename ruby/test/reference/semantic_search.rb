# frozen_string_literal: true

require 'json'
require_relative '../../lib/molecule/utilities/semantic_search'
require_relative '../../lib/molecule/providers/vector/memory'

# Keep embedding vectors deterministic while exercising the actual memory vector provider.
class Embeddings
  def initialize(trace)
    @trace = trace
  end

  def embed_query(text) = text == 'red' ? [1, 0] : [0, 1]
  def embed_documents(texts) = texts.map { |text| embed_query(text) }

  def embed(input:, model:)
    @trace << [input, model]
    { embeddings: embed_documents(Array(input)) }
  end
end

api = Molecule::SemanticSearch
collection = 'docs'
documents = JSON.parse($stdin.read, symbolize_names: true)
trace = [api.index_documents(collection:, documents: [])]
Molecule::AiEmbeddings.provider = Embeddings.new(trace)
Molecule::AiVectorStore.provider = Molecule::Providers::Vector::Memory.new
[nil, 'custom'].each do |model|
  trace << api.index_documents(collection:, documents:, model:)
  trace << api.search(collection:, query: 'red', model:, topK: 1)
  trace << api.search(collection:, query: 'blue', filter: [{ field: 'color', operator: 'eq', value: 'red' }])
  api.remove_documents(collection:, ids: ['one'])
  trace << api.search(collection:, query: 'red', minScore: 0.1)
end
puts JSON.generate(trace)
