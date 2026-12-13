# frozen_string_literal: true

require_relative '../../interfaces/ai'
require_relative '../../interfaces/ai_embeddings'
require_relative '../../interfaces/ai_vector_store'
require_relative 'support'

module Molecule
  module Ai
    module Pipelines
      # Paragraph/sentence/character text chunking for RAG pipelines.
      module RagChunker
        module_function

        def chunk_text(text, opts = {})
          max_chars = Support.fetch(opts, :maxChars) || 1000
          overlap = fetch_overlap(opts)
          prefer_para = Support.fetch(opts, :preferParagraphs) != false
          return [text] if text.length <= max_chars

          split_chunks(text, max_chars, overlap, prefer_para).reject(&:empty?)
        end

        def fetch_overlap(opts)
          val = Support.fetch(opts, :overlap)
          val.nil? ? 200 : val
        end

        def split_chunks(text, max_chars, overlap, prefer_para)
          out = []
          cursor = 0
          while cursor < text.length
            end_idx = next_boundary(text, cursor, max_chars, prefer_para)
            out << text[cursor...end_idx].strip
            break if end_idx >= text.length

            cursor = [end_idx - overlap, cursor + 1].max
          end
          out
        end

        def next_boundary(text, cursor, max_chars, prefer_para)
          end_idx = [cursor + max_chars, text.length].min
          return end_idx unless end_idx < text.length

          half = cursor + (max_chars / 2.0)
          para_end = prefer_para ? text.rindex("\n\n", end_idx) : nil
          return para_end if para_end && para_end > half

          sentence_boundary(text, end_idx, half) || end_idx
        end

        def sentence_boundary(text, end_idx, half)
          sent_end = ['. ', '! ', '? '].filter_map { |sep| text.rindex(sep, end_idx) }.max
          sent_end && sent_end > half ? sent_end + 1 : nil
        end
      end

      # RAG Q&A pipeline: chunk, embed, index, retrieve, and ground answers (@molecule/api-ai-rag-qa).
      module RagQa
        NO_SOURCES_ANSWER = "I don't know based on the provided sources."

        DEFAULT_GROUND_PROMPT = <<~PROMPT.chomp
          You are a helpful assistant answering questions using ONLY the provided context.

          If the answer is not in the context, say "I don't know based on the provided sources."

          Cite source excerpts by their [number] in the answer when relevant.

          Context:
          {{CONTEXT}}

          Question: {{QUESTION}}

          Answer:
        PROMPT

        module_function

        def chunk_text(text, opts = {})
          RagChunker.chunk_text(text, opts)
        end

        def index_document(opts)
          embeddings = Molecule::AiEmbeddings.require_provider
          vectors = Molecule::AiVectorStore.require_provider
          chunks = build_chunks(opts)
          return [] if chunks.empty?

          vector_list = call_embed_documents(embeddings, chunks.map { |c| c[:text] })
          upsert_chunks(vectors, Support.fetch(opts, :collection), chunks, vector_list)
          chunks.map { |c| c[:id] }
        end

        def delete_document(opts)
          vectors = Molecule::AiVectorStore.require_provider
          max_chunks = Support.fetch(opts, :maxChunks) || 1000
          doc_id = Support.fetch(opts, :documentId)
          ids = Array.new(max_chunks) { |i| "#{doc_id}::#{i}" }
          vectors.delete(collection: Support.fetch(opts, :collection), ids:)
          nil
        end

        def retrieve(opts)
          embeddings = Molecule::AiEmbeddings.require_provider
          vectors = Molecule::AiVectorStore.require_provider
          query_vec = call_embed_query(embeddings, Support.fetch(opts, :query))
          query_opts = build_query_opts(opts, query_vec)
          vectors.query(**query_opts).map { |hit| format_hit(hit) }
        end

        def answer_question(opts)
          sources = retrieve(retrieve_opts(opts))
          return { answer: NO_SOURCES_ANSWER, sources: [] } if sources.empty?

          context = sources.each_with_index.map { |src, i| "[#{i + 1}] #{src[:text]}" }.join("\n\n")
          prompt = build_ground_prompt(opts, context)
          answer = generate_answer(prompt, opts)
          { answer:, sources:, contextTokens: (context.length / 4.0).round }
        end

        def build_chunks(opts)
          doc_id = Support.fetch(opts, :documentId)
          base_meta = Support.fetch(opts, :metadata) || {}
          chunk_text(Support.fetch(opts, :text), Support.fetch(opts, :chunking) || {}).each_with_index.map do |txt, i|
            { id: "#{doc_id}::#{i}", text: txt, metadata: base_meta.merge(document_id: doc_id, chunk_index: i) }
          end
        end

        def call_embed_documents(embeddings, texts)
          return embeddings.embed_documents(texts) if embeddings.respond_to?(:embed_documents)

          embeddings.embedDocuments(texts)
        end

        def call_embed_query(embeddings, query)
          return embeddings.embed_query(query) if embeddings.respond_to?(:embed_query)

          embeddings.embedQuery(query)
        end

        def upsert_chunks(vectors, collection, chunks, vector_list)
          records = chunks.each_with_index.map do |chunk, i|
            { id: chunk[:id], embedding: vector_list[i], content: chunk[:text], metadata: chunk[:metadata] }
          end
          vectors.upsert(collection:, records:)
        end

        def build_query_opts(opts, query_vec)
          top_k = Support.fetch(opts, :topK) || 5
          { collection: Support.fetch(opts, :collection), embedding: query_vec, topK: top_k,
            filter: Support.fetch(opts, :filter) }.compact
        end

        def format_hit(hit)
          record = Support.fetch(hit, :record) || {}
          out = { id: Support.fetch(record, :id), text: Support.fetch(record, :content) || '',
                  score: Support.fetch(hit, :score) }
          meta = Support.fetch(record, :metadata)
          out[:metadata] = meta unless meta.nil?
          out
        end

        def retrieve_opts(opts)
          { collection: Support.fetch(opts, :collection), query: Support.fetch(opts, :question),
            topK: Support.fetch(opts, :topK) || 5, filter: Support.fetch(opts, :filter) }.compact
        end

        def build_ground_prompt(opts, context)
          template = Support.fetch(opts, :promptTemplate) || DEFAULT_GROUND_PROMPT
          template.sub('{{CONTEXT}}') { context }.sub('{{QUESTION}}') { Support.fetch(opts, :question).to_s }
        end

        def generate_answer(prompt, opts)
          ai = Molecule::Ai.require_provider
          temp = Support.fetch(opts, :temperature)
          req = { messages: [{ role: 'user', content: prompt }], model: Support.fetch(opts, :model),
                  temperature: temp.nil? ? 0.2 : temp }.compact
          Support.stream_text(ai.chat(**req))
        end
      end
    end
  end
end
