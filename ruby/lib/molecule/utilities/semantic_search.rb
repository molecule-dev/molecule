# frozen_string_literal: true

require_relative '../interfaces/ai_embeddings'
require_relative '../interfaces/ai_vector_store'

module Molecule
  # Compose the selected embeddings and vector store providers for indexing and retrieval.
  module SemanticSearch
    def self.index_documents(collection:, documents:, model: nil)
      return { indexed: 0, dimension: 0 } if documents.empty?

      embeddings = AiEmbeddings.require_provider
      store = AiVectorStore.require_provider
      vectors = document_vectors(embeddings, documents, model)
      dimension = vectors.first.length
      prepare(store, collection, dimension)
      store.upsert(collection:, records: records(documents, vectors))
      { indexed: documents.length, dimension: }
    end

    def self.remove_documents(collection:, ids:)
      AiVectorStore.require_provider.delete(collection:, ids:)
      nil
    end

    def self.search(collection:, query:, model: nil, **options)
      embeddings = AiEmbeddings.require_provider
      store = AiVectorStore.require_provider
      vector = query_vector(embeddings, query, model)
      store.query(collection:, embedding: vector, **options).map do |hit|
        hit.fetch(:record).slice(:id, :metadata, :content).merge(score: hit.fetch(:score))
      end
    end

    def self.query_vector(embeddings, query, model)
      return embeddings.embed_query(query) unless model

      embeddings.embed(input: query, model:).fetch(:embeddings).first
    end

    def self.document_vectors(embeddings, documents, model)
      input = documents.map { |document| document.fetch(:text) }
      return embeddings.embed_documents(input) unless model

      embeddings.embed(input:, model:).fetch(:embeddings)
    end

    def self.prepare(store, name, dimension)
      store.create_collection(name:, dimension:, metric: 'cosine') unless store.list_collections.include?(name)
    end

    def self.records(documents, vectors)
      documents.zip(vectors).map do |document, embedding|
        { id: document.fetch(:id), embedding:, metadata: document[:metadata], content: document.fetch(:text) }.compact
      end
    end
  end
end
