# frozen_string_literal: true

require 'json'
require 'net/http'
require_relative 'distance'

module Molecule
  module Providers
    module Vector
      # Chroma v2 stores scalar metadata alongside explicitly supplied embeddings.
      class Chroma
        include Distance

        SPACES = { 'cosine' => 'cosine', 'euclidean' => 'l2', 'inner_product' => 'ip' }.freeze

        def initialize(url: ENV.fetch('CHROMA_URL', 'http://localhost:8000'), prefix: 'mol_', **options)
          tenant = escape(options.fetch(:tenant, 'default_tenant'))
          database = escape(options.fetch(:database, 'default_database'))
          @endpoint = "#{url.chomp('/')}/api/v2/tenants/#{tenant}/databases/#{database}/collections"
          @prefix = prefix
          @metric = options.fetch(:default_metric, 'cosine')
          @key = options.fetch(:api_key) { ENV.fetch('CHROMA_API_KEY', nil) }
        end

        def name = 'chroma'

        def create_collection(name:, dimension:, metric: @metric)
          metadata = { _mol_dimension: dimension, _mol_metric: metric, 'hnsw:space' => SPACES.fetch(metric) }
          request(:post, '', { name: @prefix + name, metadata: })
          nil
        end

        def delete_collection(name)
          request(:delete, "/#{escape(@prefix + name)}")
          nil
        end

        def list_collections
          request(:get, '').filter_map do |row|
            name = row.fetch('name')
            name.delete_prefix(@prefix) if name.start_with?(@prefix)
          end.sort
        end

        def upsert(collection:, records:)
          return if records.empty?

          body = { ids: records.map { |r| r[:id] }, embeddings: records.map { |r| r[:embedding] },
                   metadatas: records.map { |record| metadata(record) } }
          post(info(collection), 'upsert', body)
          nil
        end

        def query(collection:, embedding:, **options)
          entry = info(collection)
          metric = entry.dig('metadata', '_mol_metric') || @metric
          data = post(entry, 'query', query_body(embedding, options))
          rows = data.slice('ids', 'embeddings', 'metadatas', 'distances').transform_values(&:first)
          rank(rows, metric, options[:minScore])
        end

        def fetch(collection:, ids:)
          return [] if ids.empty?

          data = post(info(collection), 'get', { ids:, include: %w[embeddings metadatas] })
          data.fetch('ids').each_index.map { |index| record(data, index) }
        end

        def delete(collection:, ids:)
          post(info(collection), 'delete', { ids: }) unless ids.empty?
          nil
        end

        private

        def query_body(embedding, options)
          body = { query_embeddings: [embedding], n_results: options.fetch(:topK, 10),
                   include: %w[embeddings metadatas distances] }
          filters = Array(options[:filter]).map do |item|
            { item[:field] => { "$#{item[:operator]}" => item[:value] } }
          end
          body[:where] = filters.size == 1 ? filters.first : { '$and' => filters } unless filters.empty?
          body
        end

        def rank(rows, metric, minimum)
          rows.fetch('distances').each_with_index.filter_map do |distance, index|
            next unless distance

            value = score(distance, metric)
            { record: record(rows, index), score: value } unless minimum && value < minimum
          end
        end

        def metadata(record)
          fields = record.fetch(:metadata, {}).select do |_, v|
            [String, Numeric, TrueClass, FalseClass].any? do |t|
              v.is_a?(t)
            end
          end
          fields['_content'] = record[:content] if record.key?(:content)
          fields
        end

        def record(data, index)
          fields = data.dig('metadatas', index) || {}
          content = fields.delete('_content')
          { id: data['ids'][index], embedding: data['embeddings'][index], content:,
            metadata: fields.empty? ? nil : fields }.compact
        end

        def escape(value) = URI.encode_www_form_component(value)
        def info(collection) = request(:get, "/#{escape(@prefix + collection)}")
        def post(entry, operation, body) = request(:post, "/#{escape(entry.fetch('id'))}/#{operation}", body)

        def request(method, path, body = nil)
          url = URI(@endpoint + path)
          req = Net::HTTP.const_get(method.capitalize).new(url)
          req['Authorization'] = "Bearer #{@key}" if @key
          req['Content-Type'] = 'application/json'
          req.body = JSON.generate(body) if body
          execute(url, req)
        end

        def execute(url, req)
          response = Net::HTTP.start(url.host, url.port, use_ssl: url.scheme == 'https') { |http| http.request(req) }
          raise "Chroma returned HTTP #{response.code}" unless response.is_a?(Net::HTTPSuccess)

          JSON.parse(response.body) unless response.body.to_s.empty?
        end
      end
    end
  end
end
