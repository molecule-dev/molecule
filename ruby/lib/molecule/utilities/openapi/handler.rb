# frozen_string_literal: true

require 'json'

module Molecule
  module Utilities
    module OpenApi
      # Framework-agnostic GET /openapi.json HTTP handler.
      class Handler
        DEFAULT_CONTENT_TYPE = 'application/json; charset=utf-8'

        def initialize(doc, pretty: false, content_type: DEFAULT_CONTENT_TYPE)
          @content_type = content_type
          @body = pretty ? JSON.pretty_generate(doc) : JSON.generate(doc)
        end

        def call(req, res)
          method = (req[:method] || req['method'] || 'GET').to_s.upcase
          unless %w[GET HEAD].include?(method)
            set_header(res, 'Allow', 'GET, HEAD')
            return send_status(res, 405, 'Method Not Allowed')
          end

          set_header(res, 'Content-Type', @content_type)
          set_status(res, 200)
          write_body(res, method)
        end

        private

        def set_header(res, name, value)
          res[:setHeader]&.call(name, value)
        end

        def set_status(res, code)
          if res[:status].respond_to?(:call)
            res[:status].call(code)
          else
            res[:statusCode] = code
          end
        end

        def write_body(res, method)
          return res[:json].call(JSON.parse(@body)) if res[:json].respond_to?(:call)
          return res[:send].call(method == 'HEAD' ? '' : @body) if res[:send].respond_to?(:call)

          res[:end]&.call(method == 'HEAD' ? nil : @body)
        end

        def send_status(res, code, message)
          set_status(res, code)
          return res[:send].call(message) if res[:send].respond_to?(:call)

          res[:end]&.call(message)
        end
      end
    end
  end
end
