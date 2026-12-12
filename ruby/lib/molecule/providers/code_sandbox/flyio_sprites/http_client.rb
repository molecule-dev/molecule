# frozen_string_literal: true

require 'json'
require_relative '../../../http'
require_relative 'errors'
require_relative 'http_sprite'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Request/response payload projection helpers for FlyioSprites::HttpClient.
        module HttpClientPayloads
          SPRITE_CONFIG_KEYS = { cpus: :cpus, ramMB: :ram_mb, storageGB: :storage_gb, region: :region }.freeze

          module_function

          def build_create_payload(name, norm)
            payload = { name: }
            payload[:environment] = norm[:environment] if norm[:environment]
            payload[:url_settings] = norm[:urlSettings] if norm[:urlSettings]
            payload[:wait_for_capacity] = norm[:waitForCapacity] if norm.key?(:waitForCapacity)
            cfg = build_sprite_config(norm[:config])
            payload[:config] = cfg if cfg
            payload
          end

          def build_sprite_config(config)
            return nil unless config.is_a?(Hash)

            norm = Dispatch.normalize_hash(config)
            out = SPRITE_CONFIG_KEYS.each_with_object({}) do |(src, dst), acc|
              acc[dst] = norm[src] unless norm[src].nil?
            end
            out.empty? ? nil : out
          end

          def build_list_query(norm)
            params = []
            max_res = Dispatch.pick_opt(norm, :maxResults, :max_results)
            token = Dispatch.pick_opt(norm, :continuationToken, :continuation_token)
            params << "max_results=#{Molecule::HTTP.encode(max_res)}" if max_res
            params << "continuation_token=#{Molecule::HTTP.encode(token)}" if token
            params << "prefix=#{Molecule::HTTP.encode(norm[:prefix])}" if norm[:prefix]
            params.empty? ? '' : "?#{params.join('&')}"
          end

          def project_list_page(data)
            rows = Array(data[:sprites]).map do |sprite|
              { name: sprite[:name], status: sprite[:status], url: sprite[:url],
                createdAt: sprite[:created_at] || sprite[:createdAt] }
            end
            {
              sprites: rows,
              hasMore: data[:has_more] == true || data[:hasMore] == true,
              nextContinuationToken: data[:next_continuation_token] || data[:nextContinuationToken]
            }
          end

          def normalize_response(res)
            status = (Dispatch.read_attr(res, :status, :statusCode, :status_code) || 200).to_i
            ok = Dispatch.read_attr(res, :ok)
            ok = (200..299).cover?(status) if ok.nil?
            body = Dispatch.read_attr(res, :body, :data)
            body = JSON.generate(body) if body.is_a?(Hash) || body.is_a?(Array)
            { status:, ok:, body: body.to_s, headers: Dispatch.read_attr(res, :headers) || {} }
          end
        end

        # Pure-Ruby REST adapter for Fly Sprites (supports injectable http: transport).
        class HttpClient
          attr_reader :base_url, :timeout_ms

          def initialize(token:, base_url: 'https://api.sprites.dev', timeout_ms: 30_000, http: nil)
            @token = token
            @base_url = base_url.to_s.sub(%r{/+\z}, '')
            @timeout_ms = timeout_ms
            @http = http
          end

          def encode(value) = Molecule::HTTP.encode(value)
          def sprite(name) = HttpSprite.new(self, { name:, url: '', status: nil })

          def create_sprite(name, options = {})
            payload = HttpClientPayloads.build_create_payload(name, Dispatch.normalize_hash(options))
            res = raw('POST', '/v1/sprites', body: payload, timeout: 120_000)
            raise_api_error('create sprite', res) unless res[:ok]

            HttpSprite.new(self, parse_json(res[:body]))
          end

          def get_sprite(name)
            res = raw('GET', "/v1/sprites/#{encode(name)}")
            raise_api_error('get sprite', res) unless res[:ok]

            HttpSprite.new(self, parse_json(res[:body]))
          end

          def list_sprites(options = {})
            query = HttpClientPayloads.build_list_query(Dispatch.normalize_hash(options))
            res = raw('GET', "/v1/sprites#{query}")
            raise_api_error('list sprites', res) unless res[:ok]

            HttpClientPayloads.project_list_page(parse_json(res[:body]))
          end

          def delete_sprite(name)
            res = raw('DELETE', "/v1/sprites/#{encode(name)}")
            return nil if res[:ok] || res[:status] == 204

            raise_api_error('delete sprite', res)
          end

          def raw(method, path, headers: {}, body: nil, timeout: nil)
            req_headers = build_headers(headers, body)
            url = "#{@base_url}#{path}"
            return custom_http(method, url, req_headers, body, timeout || @timeout_ms) if @http

            default_http(method, url, req_headers, body, timeout || @timeout_ms)
          end

          private

          def build_headers(extra, body)
            base = { 'Authorization' => "Bearer #{@token}" }
            base['Content-Type'] = 'application/json' if body.is_a?(Hash) || body.is_a?(Array)
            base.merge(extra)
          end

          def custom_http(method, url, headers, body, timeout)
            res = if @http.respond_to?(:request)
                    @http.request(url, method:, headers:, body:, timeout:)
                  else
                    @http.call(method, url, headers:, body:, timeout:)
                  end
            HttpClientPayloads.normalize_response(res)
          end

          def default_http(method, url, headers, body, timeout)
            res = Molecule::HTTP.request(url, method:, headers:, body:, timeout:, responseType: 'text')
            { status: res.fetch(:status, 200).to_i, ok: true, body: res[:data].to_s, headers: res[:headers] || {} }
          rescue Molecule::HTTP::Error => e
            raise unless e.response

            { status: e.response.fetch(:status).to_i, ok: false, body: e.response[:data].to_s,
              headers: e.response[:headers] || {} }
          end

          def parse_json(body)
            body.to_s.strip.empty? ? {} : JSON.parse(body, symbolize_names: true)
          rescue JSON::ParserError
            {}
          end

          def raise_api_error(action, res)
            parsed = parse_json(res[:body])
            msg = parsed[:error] || parsed[:message] || "Failed to #{action} (status #{res[:status]}): #{res[:body]}"
            raise APIError.new(msg, status_code: res[:status], error_code: parsed[:code])
          end
        end
      end
    end
  end
end
