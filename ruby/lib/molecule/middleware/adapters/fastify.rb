# frozen_string_literal: true

require_relative 'body_parser_base'
require_relative 'upload_parser_base'
require_relative 'cookie_parser_base'
require_relative 'cors_base'

module Molecule
  class Middleware
    module Adapters
      # Fastify 5 middleware bonds: body-parser-fastify, cookie-parser-fastify, cors-fastify.
      module Fastify
        # @molecule/api-middleware-body-parser-fastify
        module BodyParser
          BOND_NAME = 'middleware-body-parser-fastify'

          module_function

          def url_encoded?(content_type) = BodyParserBase.url_encoded?(content_type)
          def multipart_body?(content_type) = BodyParserBase.multipart_body?(content_type)
          def format_byte_limit(bytes) = UploadParser.format_byte_limit(bytes)
          def accepts_type?(types, mime_type) = UploadParser.accepts_type?(types, mime_type)

          def provider = @provider ||= BodyParserBase.create_parser({}, true)
          def json_parser_factory(**options) = BodyParserBase.create_parser(options, false)
          def raw_parser_factory(**options) = BodyParserBase.create_raw_parser(options)

          def upload_parser_factory(**)
            UploadParser.new(bond_name: BOND_NAME, **)
          end
        end

        # @molecule/api-middleware-cookie-parser-fastify
        module CookieParser
          module_function

          def sign_cookie(value, secret) = CookieParserBase.sign_cookie(value, secret)
          def unsign_cookie(signed, secrets) = CookieParserBase.unsign_cookie(signed, secrets)

          def serialize_cookie(name, value, options = {}, secret = nil, now: -> { Time.now })
            CookieParserBase.serialize_cookie(name, value, options, secret, now:)
          end

          def cookie_parser_factory(secret = nil, decode: nil)
            CookieParserBase.cookie_parser_factory(secret, decode:)
          end

          def provider = @provider ||= cookie_parser_factory
        end

        # @molecule/api-middleware-cors-fastify
        module Cors
          module_function

          def cors_factory(**) = CorsBase.cors_factory(**)
          def create_provider(env_source: -> { ENV }) = CorsBase.create_lazy_provider(env_source:)
          def provider = @provider ||= create_provider
        end
      end
    end
  end
end
