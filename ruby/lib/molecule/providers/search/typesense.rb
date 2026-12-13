# frozen_string_literal: true

require 'bigdecimal'
require_relative 'base'
require_relative 'typesense_results'

module Molecule
  module Providers
    module Search
      # Search and document import use the same schema and stable public hit shape.
      class Typesense < Base
        include TypesenseResults

        TYPES = { 'text' => 'string*', 'keyword' => 'string', 'number' => 'float',
                  'boolean' => 'bool', 'date' => 'int64', 'geo' => 'geopoint' }.freeze

        def initialize(url: nil, key: ENV.fetch('TYPESENSE_API_KEY', ''))
          host = ENV.fetch('TYPESENSE_HOST', 'localhost')
          port = ENV.fetch('TYPESENSE_PORT', '8108')
          protocol = ENV.fetch('TYPESENSE_PROTOCOL', 'http')
          super(url || "#{protocol}://#{host}:#{port}", { 'X-TYPESENSE-API-KEY' => key })
        end

        def create_index(name, schema = nil)
          request(:post, '/collections', { name:, fields: fields(schema), enable_nested_fields: true })
          nil
        rescue RequestError => e
          raise unless e.status == 409
        end

        def delete_index(name)
          request(:delete, "/collections/#{escape(name)}")
          nil
        end

        def index(name, id, document)
          request(:post, "#{path(name)}?action=upsert", { id:, **document })
          nil
        end

        def delete(name, id)
          request(:delete, "#{path(name)}/#{escape(id)}")
          nil
        end

        def get_document(name, id)
          request(:get, "#{path(name)}/#{escape(id)}").except('id')
        rescue RequestError => e
          raise unless e.status == 404

          nil
        end

        def bulk_index(name, docs)
          return { indexed: 0, failed: 0, errors: {} } if docs.empty?

          lines = docs.map { |d| JSON.generate(id: d[:id], **d[:document]) }
          rows = request(:post, "#{path(name)}/import?action=upsert", lines.join("\n"))
          raise 'Typesense returned an incomplete import response.' unless rows.size == docs.size

          import_result(rows, docs)
        end

        def suggest(index, query, options = nil)
          opts = options || {}
          params = { q: query, query_by: opts[:fields]&.join(',') || '*', per_page: opts.fetch(:limit, 10),
                     prefix: true }
          params[:num_typos] = 2 if opts[:fuzzy]
          find(index, params).fetch('hits').map { |hit| suggestion(hit) }
        end

        private

        def path(name) = "/collections/#{escape(name)}/documents"

        def find(index, params) = request(:get, "#{path(index)}/search?#{URI.encode_www_form(params)}")

        def import_result(rows, docs)
          errors = {}
          rows.zip(docs).each do |row, doc|
            errors[doc[:id]] = 'Typesense rejected the document.' unless row['success']
          end
          { indexed: docs.size - errors.size, failed: errors.size, errors: }
        end

        def suggestion(hit)
          text = hit.fetch('document').except('id').values.find { |value| value.is_a?(String) }
          { text: text || '', score: score(hit) }
        end

        def score(hit) = BigDecimal(hit.fetch('text_match', 0).to_f.to_s).to_i

        def fields(schema)
          return [{ name: '.*', type: 'auto' }] unless schema

          schema.fetch(:fields).map do |field, type|
            { name: field, type: TYPES.fetch(type, 'string'), optional: type == 'text' ? true : nil,
              facet: Array(schema[:filterableFields]).include?(field.to_s),
              sort: Array(schema[:sortableFields]).include?(field.to_s) }.compact
          end
        end

        def execute(index, query, page, size, marker)
          result = paginate(index, parameters(query, marker), page, size)
          hits = result.fetch('hits').map { |hit| format_hit(hit, marker) }
          { hits:, total: result.fetch('found', 0), facets: facets(result['facet_counts']) }.compact
        end
      end
    end
  end
end
