# frozen_string_literal: true

require 'base64'
require 'json'
require 'socket'
require 'uri'
require_relative '../../http'
require_relative '../../utilities/proxy_agent'

module Molecule
  module Providers
    module Search
      # Maps schema, queries, hits, facets, and bulk results for @molecule/api-search-elasticsearch.
      module ElasticsearchMapper
        FIELD_TYPE_MAP = {
          'text' => { type: 'text' }, 'keyword' => { type: 'keyword' }, 'number' => { type: 'double' },
          'boolean' => { type: 'boolean' }, 'date' => { type: 'date' }, 'geo' => { type: 'geo_point' }
        }.freeze

        module_function

        def build_mappings(name, schema)
          return nil unless schema

          validate_filterable_fields!(name, schema)
          props = schema.fetch(:fields).each_with_object({}) do |(field, type), out|
            out[field] = FIELD_TYPE_MAP.fetch(type.to_s, { type: 'text' })
          end
          { mappings: { properties: props } }
        end

        def validate_filterable_fields!(name, schema)
          filterable = Array(schema[:filterableFields]).map(&:to_s)
          schema.fetch(:fields).each do |field, type|
            next unless type.to_s == 'text' && filterable.include?(field.to_s)

            raise "createIndex('#{name}'): field '#{field}' is declared type 'text' AND listed in " \
                  "filterableFields. Elasticsearch 'term' filters against a text-analyzed field " \
                  'match ZERO documents with no error — this is an ES mapping mismatch, not a bug ' \
                  "in your filter. Fix: change '#{field}' to type 'keyword' in the schema if you " \
                  'only need exact-match filtering, or use two fields — one `text` field for full-' \
                  'text search and a separate `keyword` field for filtering.'
          end
        end

        def build_search_body(query, page, per_page)
          browse = query[:text].to_s.strip.empty?
          body = { query: { bool: build_bool_query(query, browse) }, from: (page - 1) * per_page,
                   size: per_page, track_total_hits: true }
          apply_search_extras(body, query, browse)
          body
        end

        def build_bool_query(query, browse)
          must = browse ? { match_all: {} } : { multi_match: { query: query[:text], type: 'best_fields' } }
          bool = { must: [must] }
          bool[:filter] = query[:filters].map { |field, value| { term: { field => { value: } } } } if query[:filters]
          bool
        end

        def apply_search_extras(body, query, browse)
          unless Array(query[:sort]).empty?
            body[:sort] = query[:sort].map { |item| { item[:field] => { order: item[:direction] } } }
          end
          apply_highlight_and_facets(body, query, browse)
        end

        def apply_highlight_and_facets(body, query, browse)
          if query[:highlight] && !browse
            body[:highlight] = { fields: { '*' => {} }, pre_tags: ['<em>'], post_tags: ['</em>'], encoder: 'html' }
          end
          return if Array(query[:facets]).empty?

          body[:aggs] = query[:facets].to_h { |facet| [facet, { terms: { field: facet, size: 100 } }] }
        end

        def format_search_result(response, query, page, per_page, elapsed_ms)
          hits_block = response[:hits] || {}
          hits = (hits_block[:hits] || []).map { |hit| format_hit(hit) }
          facets = extract_facets(query[:facets], response[:aggregations])
          out = { hits:, total: extract_total(hits_block[:total]), page:,
                  perPage: per_page, processingTimeMs: elapsed_ms }
          out[:facets] = facets unless facets.empty?
          out
        end

        def extract_total(raw) = raw.is_a?(Numeric) ? raw : (raw&.dig(:value) || 0)

        def format_hit(hit)
          out = { id: hit[:_id] || '', score: hit[:_score] || 0, document: hit[:_source] || {} }
          out[:highlights] = hit[:highlight] if hit[:highlight]
          out
        end

        def extract_facets(facet_names, aggregations)
          return {} unless Array(facet_names).any? && aggregations.is_a?(Hash)

          facet_names.each_with_object({}) do |name, out|
            buckets = aggregations[name.to_sym]&.dig(:buckets)
            next unless buckets.is_a?(Array)

            out[name.to_sym] = buckets.map { |bucket| { value: bucket[:key].to_s, count: bucket[:doc_count] } }
          end
        end

        def build_suggest_body(query, options)
          opts = options || {}
          mm = opts[:fuzzy] ? { query:, fuzziness: 'AUTO' } : { query:, type: 'phrase_prefix' }
          mm[:fields] = opts[:fields] if opts[:fields]
          { query: { multi_match: mm }, size: opts[:limit].nil? ? 10 : opts[:limit] }
        end

        def first_text_field(source)
          source.values.find { |val| val.is_a?(String) } || ''
        end

        def format_bulk_result(response, documents)
          items = response[:items] || []
          raise 'Elasticsearch returned incomplete bulk results.' unless items.length == documents.length

          errors = {}
          items.each_with_index do |item, idx|
            errors[documents[idx][:id]] = 'Elasticsearch rejected the document.' if item.dig(:index, :error)
          end
          { indexed: documents.length - errors.size, failed: errors.size, errors: }
        end
      end

      # REST transport and connectivity/auth error mapping for Elasticsearch.
      class ElasticsearchTransport
        CONNECTIVITY_ERRORS = [Errno::ECONNREFUSED, Errno::EHOSTUNREACH, SocketError,
                               Timeout::Error, Net::OpenTimeout, Net::ReadTimeout].freeze
        UNREACHABLE_MSG = 'Cannot reach Elasticsearch. Check ELASTICSEARCH_URL and that the cluster is ' \
                          'running and reachable. If the cluster requires auth, also check ' \
                          'ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.'

        attr_reader :node, :proxy_url

        def initialize(options)
          @node = (opt_or_env(options, :node, 'ELASTICSEARCH_URL') || 'http://localhost:9200').delete_suffix('/')
          @timeout = options.fetch(:requestTimeout, 30_000)
          @auth = build_auth_header(options)
          @proxy_url = Molecule::Utilities::ProxyAgent.get_proxy_url(@node)
        end

        def request(method, path, body: nil, content_type: 'application/json')
          headers = { 'accept' => 'application/json', 'content-type' => content_type }
          headers['authorization'] = @auth if @auth
          res = Molecule::HTTP.request("#{@node}#{path}", method:, headers:, body:,
                                                          timeout: @timeout, responseType: 'text')
          res[:data].to_s.empty? ? {} : JSON.parse(res[:data], symbolize_names: true)
        rescue StandardError => e
          raise map_error(e)
        end

        def map_error(error)
          return RuntimeError.new(UNREACHABLE_MSG) if connectivity_error?(error)
          return auth_error(error.response[:status]) if auth_failure?(error)

          error
        end

        private

        def opt_or_env(options, key, env_key)
          options[key].nil? ? ENV.fetch(env_key, nil) : options[key]
        end

        def build_auth_header(options)
          api_key = opt_or_env(options, :apiKey, 'ELASTICSEARCH_API_KEY')
          return "ApiKey #{api_key}" unless api_key.to_s.empty?

          user = opt_or_env(options, :username, 'ELASTICSEARCH_USERNAME')
          pass = opt_or_env(options, :password, 'ELASTICSEARCH_PASSWORD')
          return nil if user.to_s.empty? || pass.to_s.empty?

          "Basic #{Base64.strict_encode64("#{user}:#{pass}")}"
        end

        def connectivity_error?(error)
          CONNECTIVITY_ERRORS.any? { |klass| error.is_a?(klass) } ||
            (error.is_a?(Molecule::HTTP::Error) && error.response.nil?)
        end

        def auth_failure?(error)
          error.is_a?(Molecule::HTTP::Error) && [401, 403].include?(error.response&.dig(:status))
        end

        def auth_error(status)
          RuntimeError.new(
            "Elasticsearch rejected the request as unauthorized (HTTP #{status}). Check " \
            'ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.'
          )
        end
      end

      # Elasticsearch search provider implementing @molecule/api-search-elasticsearch.
      class Elasticsearch
        def initialize(**options)
          @index_prefix = options[:indexPrefix]
          @transport = ElasticsearchTransport.new(options)
        end

        def proxy_url = @transport.proxy_url

        def create_index(name, schema = nil)
          body = ElasticsearchMapper.build_mappings(name, schema)
          @transport.request('PUT', "/#{encode(resolve_index(name))}", body: body && JSON.generate(body))
          nil
        rescue Molecule::HTTP::Error => e
          raise unless already_exists_error?(e)
        end

        def delete_index(name)
          @transport.request('DELETE', "/#{encode(resolve_index(name))}")
          nil
        end

        def index(index_name, id, document)
          path = "/#{encode(resolve_index(index_name))}/_doc/#{encode(id)}?refresh=wait_for"
          @transport.request('PUT', path, body: JSON.generate(document))
          nil
        end

        def bulk_index(index_name, documents)
          return { indexed: 0, failed: 0, errors: {} } if documents.empty?

          resolved = resolve_index(index_name)
          ndjson = "#{documents.flat_map { |doc| bulk_pair(resolved, doc) }.join("\n")}\n"
          res = @transport.request('POST', '/_bulk?refresh=wait_for', body: ndjson,
                                                                      content_type: 'application/x-ndjson')
          ElasticsearchMapper.format_bulk_result(res, documents)
        end

        def search(index_name, query)
          page, per_page = validate_pagination!(query)
          start = clock_ms
          body = ElasticsearchMapper.build_search_body(query, page, per_page)
          res = @transport.request('POST', "/#{encode(resolve_index(index_name))}/_search", body: JSON.generate(body))
          ElasticsearchMapper.format_search_result(res, query, page, per_page, clock_ms - start)
        end

        def delete(index_name, id)
          @transport.request('DELETE', "/#{encode(resolve_index(index_name))}/_doc/#{encode(id)}?refresh=wait_for")
          nil
        end

        def suggest(index_name, query, options = nil)
          body = ElasticsearchMapper.build_suggest_body(query, options)
          res = @transport.request('POST', "/#{encode(resolve_index(index_name))}/_search", body: JSON.generate(body))
          (res.dig(:hits, :hits) || []).map do |hit|
            { text: ElasticsearchMapper.first_text_field(hit[:_source] || {}), score: hit[:_score] || 0 }
          end
        end

        def get_document(index_name, id)
          res = @transport.request('GET', "/#{encode(resolve_index(index_name))}/_doc/#{encode(id)}")
          res[:_source]
        rescue Molecule::HTTP::Error => e
          raise unless e.response&.dig(:status) == 404

          nil
        end

        private

        def resolve_index(name) = @index_prefix.to_s.empty? ? name : "#{@index_prefix}-#{name}"
        def encode(segment) = URI.encode_uri_component(segment.to_s)
        def clock_ms = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)

        def bulk_pair(resolved, doc)
          [JSON.generate(index: { _index: resolved, _id: doc[:id] }), JSON.generate(doc[:document])]
        end

        def validate_pagination!(query)
          page = query[:page].nil? ? 1 : query[:page]
          per_page = query[:perPage].nil? ? 20 : query[:perPage]
          return [page, per_page] if valid_page_nums?(page, per_page)

          raise RangeError, 'Invalid search page or perPage'
        end

        def valid_page_nums?(page, per_page)
          page.is_a?(Integer) && per_page.is_a?(Integer) && page.positive? && !per_page.negative?
        end

        def already_exists_error?(error)
          parsed = JSON.parse(error.response&.dig(:data).to_s, symbolize_names: true)
          parsed.dig(:error, :type) == 'resource_already_exists_exception'
        rescue JSON::ParserError
          false
        end
      end
    end
  end
end
