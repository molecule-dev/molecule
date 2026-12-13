# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../i18n'

module Molecule
  class Middleware
    module Adapters
      # Shared bounded JSON, URL-encoded form, and raw buffer parser for Fastify and NestJS bonds.
      module BodyParserBase
        MEGABYTE = 1024 * 1024
        FORM_MAX_FIELDS = 100
        FORM_MAX_FIELD_BYTES = MEGABYTE
        FORM_MAX_TOTAL_BYTES = 2 * MEGABYTE
        UNITS = { 'b' => 1, 'kb' => 1024, 'mb' => MEGABYTE, 'gb' => MEGABYTE * 1024 }.freeze

        class PayloadTooLarge < StandardError; end

        # Tagged client error forwarded to Fastify/NestJS terminal error handlers.
        class TaggedBodyError < StandardError
          attr_reader :status_code, :error_key

          def initialize(status_code, error_key, message)
            @status_code = status_code
            @error_key = error_key
            super(message)
          end
        end

        module_function

        def url_encoded?(content_type)
          %r{\Aapplication/x-www-form-urlencoded(?:\s*;|\z)}i.match?(content_type.to_s)
        end

        def multipart_body?(content_type)
          %r{\Amultipart/}i.match?(content_type.to_s)
        end

        def byte_limit(limit)
          match = /\A([\d.]+)\s*(b|kb|mb|gb)?\z/i.match(limit.to_s)
          unit = UNITS.fetch((match[2] || 'b').downcase) if match
          bytes = (match[1].to_f * unit).floor if match
          return bytes if bytes&.between?(1, (2**53) - 1)

          raise RangeError, 'Invalid request body limit.'
        end

        def header_value(value)
          value.is_a?(Array) ? (value.first || '') : (value || '').to_s
        end

        def media_type_of(req)
          header_value(req.headers['content-type']).split(';').first.to_s.strip.downcase
        end

        def matches_type?(actual, offered)
          major, minor = offered.downcase.split('/', 2)
          actual_major, actual_minor = actual.split('/', 2)
          return actual == offered.downcase unless minor && actual_minor
          return false unless major == '*' || major == actual_major

          matches_minor?(actual_minor, minor)
        end

        def matches_minor?(actual_minor, minor)
          minor == '*' || minor == actual_minor || (minor.start_with?('*+') && actual_minor.end_with?(minor[1..]))
        end

        def read_stream_bytes(stream, limit, content_length = nil)
          declared = Float(header_value(content_length), exception: false)
          raise PayloadTooLarge if declared&.finite? && declared > limit

          drain_bounded(stream, limit)
        end

        def drain_bounded(stream, limit)
          buf = String.new(encoding: Encoding::BINARY)
          while (chunk = stream.read([16_384, limit + 1 - buf.bytesize].min))
            break if chunk.empty?

            buf << chunk.b
            raise PayloadTooLarge if buf.bytesize > limit
          end
          buf
        end

        def parse_form(raw)
          data = {}
          total_bytes = 0
          pairs = URI.decode_www_form(raw)
          raise PayloadTooLarge if pairs.length > FORM_MAX_FIELDS

          pairs.each do |name, value|
            total_bytes += check_form_field(name, value, total_bytes)
            data[name] = decode_form_value(value)
          end
          data
        end

        def check_form_field(name, value, running_total)
          field_bytes = value.bytesize
          raise PayloadTooLarge if field_bytes > FORM_MAX_FIELD_BYTES

          delta = name.bytesize + field_bytes
          raise PayloadTooLarge if running_total + delta > FORM_MAX_TOTAL_BYTES

          delta
        end

        def decode_form_value(value)
          JSON.parse(value)
        rescue JSON::ParserError
          value
        end

        def tagged_client_error(size_error)
          key = size_error ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest'
          default = size_error ? 'The request is too large.' : 'Bad request.'
          TaggedBodyError.new(size_error ? 413 : 400, key, I18n.t(key, default:))
        end

        def create_parser(options, parse_forms) = JsonFormParser.new(options, parse_forms)
        def create_raw_parser(options = {}) = RawParser.new(options)

        # Middleware implementing JSON + optional URL-encoded parsing for Fastify and NestJS.
        class JsonFormParser
          def initialize(options, parse_forms)
            @parse_forms = parse_forms
            @limit = BodyParserBase.byte_limit(options[:limit] || (parse_forms ? '2mb' : '100kb'))
            @types = Array(options[:type] || 'application/json')
            @strict = options.fetch(:strict, true)
          end

          def call(req, res, next_fn)
            return skip(req, next_fn) unless req.headers

            raw_ct = BodyParserBase.header_value(req.headers['content-type'])
            return skip(req, next_fn) if BodyParserBase.multipart_body?(raw_ct)

            parse_or_skip(req, res, next_fn, raw_ct)
          end

          private

          def parse_or_skip(req, res, next_fn, raw_ct)
            form = @parse_forms && BodyParserBase.url_encoded?(raw_ct)
            return skip(req, next_fn) if !req.body.nil? || (!form && !matches_json?(req))

            stream = resolve_stream(req)
            stream ? consume(req, res, next_fn, stream, form) : set_empty(req, next_fn)
          end

          def matches_json?(req)
            media = BodyParserBase.media_type_of(req)
            @types.any? { |offered| BodyParserBase.matches_type?(media, offered) }
          end

          def consume(req, res, next_fn, stream, form)
            raw = BodyParserBase.read_stream_bytes(stream, @limit, req.headers['content-length'])
                                .force_encoding(Encoding::UTF_8)
            assign_body(req, raw, form)
            next_fn.call
          rescue PayloadTooLarge, JSON::ParserError, ArgumentError => e
            handle_error(res, next_fn, form, e.is_a?(PayloadTooLarge))
          end

          def assign_body(req, raw, form)
            return req.body = BodyParserBase.parse_form(raw) if form

            req.raw_body = raw if @parse_forms && !raw.empty?
            raise JSON::ParserError, 'JSON request must contain an object or array.' if invalid_strict?(raw)

            req.body = raw.empty? ? {} : JSON.parse(raw)
          end

          def invalid_strict?(raw)
            @strict && !raw.empty? && !/\A[\x20\t\r\n]*[\[{]/.match?(raw)
          end

          def handle_error(res, next_fn, form, large)
            err = BodyParserBase.tagged_client_error(large)
            return next_fn.call(err) unless form

            res.status(err.status_code).send({ error: err.message, errorKey: err.error_key })
          end

          def resolve_stream(req)
            return req.raw if req.respond_to?(:raw) && req.raw.respond_to?(:read)

            req.respond_to?(:read) ? req : nil
          end

          def skip(req, next_fn)
            req.body = {} if req.body.nil?
            next_fn.call
          end

          def set_empty(req, next_fn)
            req.body = {}
            next_fn.call
          end
        end

        # Middleware buffering raw binary payloads onto req.body and req.raw_body.
        class RawParser
          def initialize(options = {})
            @limit = BodyParserBase.byte_limit(options[:limit] || '100kb')
            @types = Array(options[:type] || 'application/octet-stream')
          end

          def call(req, _res, next_fn)
            return empty_binary(req, next_fn) unless req.headers
            return next_fn.call if !req.body.nil? || !matches_raw?(req)

            read_raw(req, next_fn)
          end

          private

          def matches_raw?(req)
            media = BodyParserBase.media_type_of(req)
            @types.any? { |offered| BodyParserBase.matches_type?(media, offered) }
          end

          def read_raw(req, next_fn)
            stream = readable_stream(req)
            return empty_binary(req, next_fn) unless stream

            store_raw(req, BodyParserBase.read_stream_bytes(stream, @limit, req.headers['content-length']))
            next_fn.call
          rescue PayloadTooLarge, StandardError => e
            next_fn.call(BodyParserBase.tagged_client_error(e.is_a?(PayloadTooLarge)))
          end

          def readable_stream(req) = req.respond_to?(:raw) && req.raw.respond_to?(:read) ? req.raw : nil

          def store_raw(req, buf)
            req.body = buf
            req.raw_body = buf.dup.force_encoding(Encoding::UTF_8).scrub unless buf.empty?
          end

          def empty_binary(req, next_fn)
            req.body = String.new(encoding: Encoding::BINARY) if req.body.nil?
            next_fn.call
          end
        end
      end
    end
  end
end
