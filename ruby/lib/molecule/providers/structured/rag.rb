# frozen_string_literal: true

require_relative 'completion'

module Molecule
  module Providers
    module Structured
      # Answer with the documents returned by the registered embedding and vector store providers.
      class Rag < Completion
        GROUNDING = 'Answer the question using ONLY the provided context. Cite sources as [n]. ' \
                    'If the context is insufficient, say so.'
        EMPTY = 'The context is empty — no relevant documents were retrieved. Tell the user ' \
                'you do not have information on that rather than guessing.'

        def ingest(input) = search.index_documents(**input.slice(:collection, :documents, :model))
        def remove(input) = search.remove_documents(**input.slice(:collection, :ids))

        def query(input)
          options = input.slice(:collection, :query, :filter, :minScore)
          sources = search.search(**options, topK: input[:topK] || 5)
          adapter = resolve(input[:provider])
          answer, usage = complete(adapter, **request(input, sources))
          { answer:, sources:, usage: }.compact
        end

        private

        def search
          require_relative '../../utilities/semantic_search'
          Molecule::SemanticSearch
        end

        def missing(named) = "AI provider \"#{named}\" is not bonded. Bond it before querying."

        def failure(event)
          ModelError.new('AI generation failed while producing a grounded answer', event)
        end

        def request(input, sources)
          parts = [GROUNDING]
          parts << EMPTY if sources.empty?
          parts << input[:system] unless input[:system].to_s.empty?
          content = "Context:\n#{context(sources)}\n\nQuestion: #{input[:query]}"
          input.slice(:model, :signal).merge(system: parts.join("\n\n"), messages: [{ role: 'user', content: }])
        end

        def context(sources)
          return '(no relevant documents were found)' if sources.empty?

          sources.map.with_index { |hit, i| "[#{i + 1}] #{hit[:content]}" }.join("\n\n")
        end
      end
    end
  end
end
