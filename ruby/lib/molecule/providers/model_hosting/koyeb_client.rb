# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Providers
    module ModelHosting
      # Koyeb REST API error and HTTP client.
      module KoyebApi
        KOYEB_API = 'https://app.koyeb.com'
        CODE_RE = /\A[a-zA-Z0-9_]{1,50}\z/

        # Koyeb API error carrying HTTP status and optional Koyeb error code.
        class KoyebApiError < StandardError
          attr_reader :status, :code

          def initialize(message, status, code = nil)
            super(message)
            @status = status
            @code = code
          end
        end

        # Thin Koyeb REST v1 client.
        class KoyebClient
          def initialize(token_proc, base_url)
            @token_proc = token_proc
            @base_url = base_url
          end

          def find_app(name)
            res = call('GET', "/v1/apps?name=#{Support.encode_component(name)}")
            Array(res&.dig(:apps)).find { |a| a[:name] == name }
          end

          def get_app(id) = call('GET', "/v1/apps/#{id}")&.dig(:app)

          def create_app(name) = call('POST', '/v1/apps', { name: }).fetch(:app)

          def delete_app(id)
            call('DELETE', "/v1/apps/#{id}")
            nil
          end

          def find_service(app_id, name)
            query = "app_id=#{Support.encode_component(app_id)}&name=#{Support.encode_component(name)}"
            res = call('GET', "/v1/services?#{query}")
            Array(res&.dig(:services)).find { |s| s[:name] == name }
          end

          def list_services
            out = []
            offset = 0
            loop do
              res = call('GET', "/v1/services?limit=100&offset=#{offset}")
              page = Array(res&.dig(:services))
              out.concat(page)
              return out if !res&.dig(:has_next) || page.empty?

              offset += 100
            end
          end

          def get_service(id) = call('GET', "/v1/services/#{id}")&.dig(:service)

          def create_service(app_id, definition)
            call('POST', '/v1/services', { app_id:, definition: }).fetch(:service)
          end

          def get_definition(id) = call('GET', "/v1/deployments/#{id}")&.dig(:deployment, :definition)

          def update_service(id, definition)
            call('PUT', "/v1/services/#{id}", { definition: }).fetch(:service)
          end

          private

          def call(method, path, body = nil)
            headers = { 'authorization' => "Bearer #{@token_proc.call}", 'content-type' => 'application/json' }
            payload = body.nil? ? nil : JSON.generate(body)
            res = Support.raw_request(method, "#{@base_url}#{path}", headers:, body: payload)
            parse_response(method, res)
          end

          def parse_response(method, res)
            return nil if res[:status] == 404

            json = Support.parse_json_object(res[:body])
            return json if res[:ok]

            raw_code = json[:code]
            code = raw_code.is_a?(String) && CODE_RE.match?(raw_code) ? raw_code : nil
            raise KoyebApiError.new("Koyeb #{method} failed (#{res[:status]})", res[:status], code)
          end
        end
      end
    end
  end
end
