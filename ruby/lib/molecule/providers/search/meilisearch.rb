# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Search
      # Writes are complete only after the asynchronous index task succeeds.
      class Meilisearch < Base
        EXCLUDED = %w[_formatted _matchesPosition _rankingScore _rankingScoreDetails _federation].freeze

        def initialize(url: ENV.fetch('MEILISEARCH_URL', 'http://localhost:7700'),
                       key: ENV.fetch('MEILISEARCH_API_KEY', ''), timeout_ms: 30_000)
          raise RangeError, 'Meilisearch task timeout cannot be negative' if timeout_ms.negative?

          @timeout = timeout_ms
          super(url, { 'Authorization' => "Bearer #{key}" })
        end

        def create_index(name, schema = nil)
          task(:post, '/indexes', { uid: name, primaryKey: 'id' }, existing: true)
          return unless schema

          %w[searchable filterable sortable].each do |property|
            fields = schema[:"#{property}Fields"]
            task(:put, "#{path(name)}/settings/#{property}-attributes", fields) unless Array(fields).empty?
          end
          nil
        end

        def delete_index(name) = task(:delete, path(name))
        def delete(name, id) = task(:delete, "#{path(name)}/documents/#{escape(id)}")
        def index(name, id, document) = write(name, [{ id:, **document }])

        def bulk_index(name, documents)
          write(name, documents.map { |d| { id: d[:id], **d[:document] } }) unless documents.empty?
          { indexed: documents.length, failed: 0, errors: {} }
        rescue RuntimeError => e
          { indexed: 0, failed: documents.length, errors: documents.to_h { |d| [d[:id], e.message] } }
        end

        def get_document(name, id)
          request(:get, "#{path(name)}/documents/#{escape(id)}").except('id')
        rescue RequestError => e
          raise unless e.code == 'document_not_found'

          nil
        end

        def suggest(index, query, options = nil)
          options ||= {}
          params = { q: query, limit: options.fetch(:limit, 10), showRankingScore: true,
                     attributesToSearchOn: options[:fields] }.compact
          request(:post, "#{path(index)}/search", params).fetch('hits').map do |hit|
            field = text_field(hit)
            { text: field&.last || '', score: hit.fetch('_rankingScore', 0) }
          end
        end

        private

        def text_field(hit) = hit.find { |k, v| k != 'id' && !k.start_with?('_') && v.is_a?(String) }

        def path(name) = "/indexes/#{escape(name)}"
        def write(name, documents) = task(:post, "#{path(name)}/documents?primaryKey=id", documents)

        def task(method, endpoint, payload = nil, existing: false)
          id = request(method, endpoint, payload).fetch('taskUid')
          result = wait(id)
          return if result['status'] == 'succeeded' || (existing && result.dig('error',
                                                                               'code') == 'index_already_exists')

          raise 'Meilisearch did not complete its task.'
        rescue RequestError
          raise 'Meilisearch task request failed.'
        end

        def wait(id)
          deadline = clock + @timeout
          loop do
            result = request(:get, "/tasks/#{id}")
            return result unless %w[enqueued processing].include?(result['status'])
            raise 'Meilisearch task request failed.' if clock >= deadline

            sleep 0.02
          end
        end

        def execute(index, query, page, size, marker)
          params = parameters(query, marker).merge(limit: size, offset: (page - 1) * size)
          result = request(:post, "#{path(index)}/search", params)
          hits = result.fetch('hits').map { |hit| format_hit(hit, marker) }
          { hits:, total: result.fetch('estimatedTotalHits', hits.size), facets: facets(result) }.compact
        end

        def facets(result)
          result['facetDistribution']&.transform_values do |counts|
            counts.map { |value, count| { value:, count: } }
          end
        end

        def parameters(query, marker)
          params = criteria(query)
          return params unless marker

          params.merge(attributesToHighlight: ['*'], highlightPreTag: "#{marker}[", highlightPostTag: "#{marker}]")
        end

        def filter_strings(query)
          filters(query, 'Meilisearch') { |key, value| "#{key} = #{JSON.generate(value.to_s)}" }
        end

        def criteria(query)
          params = { q: query[:text], showRankingScore: true }
          params[:filter] = filter_strings(query) if query[:filters]
          params[:sort] = sort(query) unless Array(query[:sort]).empty?
          params[:facets] = query[:facets] unless Array(query[:facets]).empty?
          params
        end

        def format_hit(hit, marker)
          result = { id: hit['id'].to_s, score: hit.fetch('_rankingScore', 0), document: hit.except(*EXCLUDED) }
          return result unless marker && hit['_formatted']

          fields = hit['_formatted'].select { |_, v| v.is_a?(String) && v.include?("#{marker}[") }
          result[:highlights] = fields.transform_values { |v| [highlight(v, marker)] } unless fields.empty?
          result
        end
      end
    end
  end
end
