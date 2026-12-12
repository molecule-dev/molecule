# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Providers
    module ModelHosting
      # RunPod REST v1 and GraphQL client helpers.
      module RunPodApi
        RUNPOD_REST = 'https://rest.runpod.io/v1'
        RUNPOD_GRAPHQL = 'https://api.runpod.io/graphql'
        FIELD_RE = /\A[A-Za-z_][A-Za-z0-9_]*\z/

        # RunPod API error carrying the HTTP status.
        class RunPodApiError < StandardError
          attr_reader :status

          def initialize(message, status)
            super(message)
            @status = status
          end
        end

        module_function

        def to_graphql_literal(value)
          return 'null' if value.nil?
          return "[#{value.map { |v| to_graphql_literal(v) }.join(', ')}]" if value.is_a?(Array)
          return graphql_object(value) if value.is_a?(Hash)

          JSON.generate(value)
        end

        def graphql_object(hash)
          fields = hash.map do |k, v|
            key = k.to_s
            raise 'Invalid GraphQL input field name' unless FIELD_RE.match?(key)

            "#{key}: #{to_graphql_literal(v)}"
          end
          "{ #{fields.join(', ')} }"
        end

        # Thin RunPod REST + GraphQL API client.
        class RunPodClient
          def initialize(api_key_proc, rest_base_url, graphql_url)
            @api_key_proc = api_key_proc
            @rest_base_url = rest_base_url
            @graphql_url = graphql_url
          end

          def list_templates = rest('GET', '/templates') || []

          def create_template(body)
            template = rest('POST', '/templates', body)
            raise RunPodApiError.new('RunPod did not return a template ID', 502) unless template&.dig(:id)

            template
          end

          def update_template(id, body)
            rest('PATCH', "/templates/#{Support.encode_component(id)}", body)
            nil
          end

          def delete_template(id)
            rest('DELETE', "/templates/#{Support.encode_component(id)}")
            nil
          end

          def list_endpoints = rest('GET', '/endpoints') || []

          def get_endpoint(id)
            rest('GET', "/endpoints/#{Support.encode_component(id)}?includeWorkers=true")
          end

          def update_endpoint(id, body)
            rest('PATCH', "/endpoints/#{Support.encode_component(id)}", body)
          end

          def delete_endpoint(id)
            rest('DELETE', "/endpoints/#{Support.encode_component(id)}")
            nil
          end

          def create_load_balancing_endpoint(input)
            literal = RunPodApi.to_graphql_literal(input.merge(type: 'LB'))
            data = graphql("mutation { saveEndpoint(input: #{literal}) { id name } }")
            endpoint = data&.dig(:saveEndpoint)
            raise RunPodApiError.new('RunPod did not return an endpoint ID', 502) unless endpoint&.dig(:id)

            endpoint
          end

          private

          def headers
            { 'authorization' => "Bearer #{@api_key_proc.call}", 'content-type' => 'application/json' }
          end

          def rest(method, path, body = nil)
            payload = body.nil? ? nil : JSON.generate(body)
            res = Support.raw_request(method, "#{@rest_base_url}#{path}", headers:, body: payload)
            parse_rest(method, res)
          end

          def parse_rest(method, res)
            return nil if [404, 204].include?(res[:status])
            raise RunPodApiError.new("RunPod #{method} failed (#{res[:status]})", res[:status]) unless res[:ok]
            return nil if res[:body].empty?

            JSON.parse(res[:body], symbolize_names: true)
          rescue JSON::ParserError
            raise RunPodApiError.new('RunPod REST returned non-JSON data', res[:status])
          end

          def graphql(query)
            res = Support.raw_request('POST', @graphql_url, headers:, body: JSON.generate(query:))
            json = Support.parse_json_object(res[:body])
            if !res[:ok] || Array(json[:errors]).any?
              raise RunPodApiError.new("RunPod GraphQL setup failed (#{res[:status]})", res[:status])
            end

            json[:data]
          end
        end
      end
    end
  end
end
