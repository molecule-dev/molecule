# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Vector
      # Metric mapping, filter compilation and metadata helpers for Pinecone.
      module PineconeSupport
        CONTROL_URL = 'https://api.pinecone.io'
        API_VERSION = '2026-04'
        UPSERT_BATCH_SIZE = 100
        CONTENT_KEY = :_content
        NAMESPACE = '__default__'
        MISSING_KEY = 'The client configuration must have required property: apiKey. ' \
                      'You can find the configuration values for your project in the Pinecone ' \
                      'developer console at https://app.pinecone.io.'
        OP_MAP = { 'eq' => '$eq', 'ne' => '$ne', 'gt' => '$gt', 'gte' => '$gte',
                   'lt' => '$lt', 'lte' => '$lte', 'in' => '$in' }.freeze

        module_function

        def to_pinecone_metric(metric) = metric == 'inner_product' ? 'dotproduct' : metric
        def from_pinecone_metric(metric) = metric == 'dotproduct' ? 'inner_product' : metric

        def normalize_score(score, metric)
          metric == 'euclidean' ? 1.0 / (1 + score) : score
        end

        def build_filter(filters)
          conditions = filters.map { |item| { item[:field] => { OP_MAP.fetch(item[:operator]) => item[:value] } } }
          conditions.length == 1 ? conditions.first : { '$and' => conditions }
        end

        def encode_record(record)
          meta = (record[:metadata] || {}).dup
          meta[CONTENT_KEY] = record[:content] unless record[:content].nil?
          { id: record[:id], values: record[:embedding], metadata: meta }
        end

        def decode_record(row)
          meta = (row[:metadata] || {}).dup
          content = meta.delete(CONTENT_KEY)
          { id: row[:id], embedding: row[:values] || [],
            metadata: meta.empty? ? nil : meta, content: }.compact
        end
      end

      # HTTP control-plane and data-plane client helpers for Pinecone REST API.
      module PineconeTransport
        private

        def index_name(collection) = "#{@index_prefix}#{collection}"
        def collection_name(pinecone_name) = pinecone_name.delete_prefix(@index_prefix)

        def headers(has_body)
          out = { 'api-key' => @api_key, 'x-pinecone-api-version' => PineconeSupport::API_VERSION }
          out['content-type'] = 'application/json' if has_body
          out
        end

        def control_request(method, path, body = nil)
          execute_request(method, "#{@control_url}#{path}", body)
        end

        def data_request(host, method, path, body = nil)
          base = host.start_with?('http://', 'https://') ? host : "https://#{host}"
          execute_request(method, "#{base}#{path}", body)
        end

        def execute_request(method, url, body)
          opts = { headers: headers(!body.nil?), responseType: 'text' }
          response = send_http(method, url, body, opts)
          raw = response[:data].to_s
          raw.empty? ? {} : JSON.parse(raw, symbolize_names: true)
        end

        def send_http(method, url, body, opts)
          return Molecule::HTTP.post(url, body, **opts) if method == :post
          return Molecule::HTTP.delete(url, **opts) if method == :delete

          Molecule::HTTP.get(url, **opts)
        end

        def describe_index(name)
          desc = control_request(:get, "/indexes/#{URI.encode_uri_component(name)}")
          @host_cache[name] = desc[:host] if desc[:host]
          desc
        end

        def resolve_host(collection)
          name = index_name(collection)
          @host_cache[name] || describe_index(name).fetch(:host)
        end

        def resolve_metric(collection)
          return @metric_cache[collection] if @metric_cache.key?(collection)

          desc = describe_index(index_name(collection))
          @metric_cache[collection] = PineconeSupport.from_pinecone_metric(desc.fetch(:metric))
        end

        def wait_for_ready(name)
          loop do
            desc = describe_index(name)
            return if desc.dig(:status, :ready) == true

            @sleeper.call(1)
          end
        end
      end

      # Pinecone serverless vector store provider mapping collections to prefixed indexes.
      class Pinecone
        include PineconeTransport

        def initialize(sleeper: ->(seconds) { sleep(seconds) }, **config)
          @api_key = config.key?(:apiKey) ? config[:apiKey].to_s : ENV.fetch('PINECONE_API_KEY', '')
          raise ArgumentError, PineconeSupport::MISSING_KEY if @api_key.empty?

          @sleeper = sleeper
          @metric_cache = {}
          @host_cache = {}
          configure(config)
        end

        def name = 'pinecone'

        def create_collection(name:, dimension:, metric: @default_metric)
          idx_name = index_name(name)
          body = { name: idx_name, dimension:, metric: PineconeSupport.to_pinecone_metric(metric),
                   spec: { serverless: { cloud: @cloud, region: @region } } }
          res = control_request(:post, '/indexes', body)
          @host_cache[idx_name] = res[:host] if res[:host]
          wait_for_ready(idx_name) if @wait_until_ready
          @metric_cache[name] = metric
          nil
        end

        def delete_collection(name)
          idx_name = index_name(name)
          control_request(:delete, "/indexes/#{URI.encode_uri_component(idx_name)}")
          @metric_cache.delete(name)
          @host_cache.delete(idx_name)
          nil
        end

        def list_collections
          indexes = Array(control_request(:get, '/indexes')[:indexes])
          indexes.each { |idx| @host_cache[idx[:name]] = idx[:host] if idx[:host] }
          indexes.filter_map do |idx|
            collection_name(idx[:name]) if idx[:name].to_s.start_with?(@index_prefix)
          end.sort
        end

        def upsert(collection:, records:)
          return if records.empty?

          host = resolve_host(collection)
          encoded = records.map { |rec| PineconeSupport.encode_record(rec) }
          encoded.each_slice(PineconeSupport::UPSERT_BATCH_SIZE) do |batch|
            data_request(host, :post, '/vectors/upsert',
                         { vectors: batch, namespace: PineconeSupport::NAMESPACE })
          end
          nil
        end

        def query(collection:, embedding:, **options)
          metric = resolve_metric(collection)
          body = build_query_body(embedding, options)
          matches = Array(data_request(resolve_host(collection), :post, '/query', body)[:matches])
          rank_matches(matches, metric, options[:minScore])
        end

        def fetch(collection:, ids:)
          return [] if ids.empty?

          params = ids.map { |id| "ids=#{URI.encode_uri_component(id)}" }
          params << "namespace=#{PineconeSupport::NAMESPACE}"
          res = data_request(resolve_host(collection), :get, "/vectors/fetch?#{params.join('&')}")
          (res[:vectors] || res[:records] || {}).values.map { |row| PineconeSupport.decode_record(row) }
        end

        def delete(collection:, ids:)
          return if ids.empty?

          data_request(resolve_host(collection), :post, '/vectors/delete',
                       { ids:, namespace: PineconeSupport::NAMESPACE })
          nil
        end

        private

        def configure(config)
          @cloud = config[:cloud] || 'aws'
          @region = config[:region] || 'us-east-1'
          @index_prefix = config.fetch(:indexPrefix, 'mol-')
          @default_metric = config[:defaultMetric] || 'cosine'
          @wait_until_ready = config.fetch(:waitUntilReady, true)
          @control_url = (config[:controlUrl] || PineconeSupport::CONTROL_URL).sub(%r{/+\z}, '')
        end

        def build_query_body(embedding, options)
          body = { namespace: PineconeSupport::NAMESPACE, topK: options.fetch(:topK, 10),
                   includeValues: true, includeMetadata: true, vector: embedding }
          filters = Array(options[:filter])
          body[:filter] = PineconeSupport.build_filter(filters) unless filters.empty?
          body
        end

        def rank_matches(matches, metric, min_score)
          matches.filter_map do |match|
            score = PineconeSupport.normalize_score(match[:score] || 0, metric)
            next if min_score && score < min_score

            { record: PineconeSupport.decode_record(match), score: }
          end
        end
      end
    end
  end
end
