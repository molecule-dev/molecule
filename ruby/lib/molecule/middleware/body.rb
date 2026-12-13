# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../i18n'

module Molecule
  class Middleware
    # Pluggable request parsers. Multipart routes resolve their factory on first use.
    module Body
      SLOT = 'middleware:body-parser'
      JSON_FACTORY = 'middleware:body-parser:json-factory'
      UPLOAD_FACTORY = 'middleware:body-parser:upload-factory'
      HINT = 'Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express)'
      DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
      DEFAULT_MAX_FIELDS = 20
      DEFAULT_MAX_FIELD_BYTES = 64 * 1024

      def self.parser=(instance)
        Bond.bond(SLOT, instance)
      end

      def self.parser? = Bond.bonded?(SLOT)

      def self.parser
        Bond.get(SLOT) || raise(Bond::ConfigurationError, "No body parser implementation has been bonded. #{HINT}.")
      end

      def self.call(env, &) = parser.call(env, &)

      def self.json_factory=(instance)
        Bond.bond(JSON_FACTORY, instance)
      end

      def self.json_factory = Bond.get(JSON_FACTORY)

      def self.json(**)
        maker = json_factory || raise(Bond::ConfigurationError, "No JSON parser factory has been bonded. #{HINT}.")
        maker.call(**)
      end

      def self.upload_factory=(instance)
        Bond.bond(UPLOAD_FACTORY, instance)
      end

      def self.upload_factory = Bond.get(UPLOAD_FACTORY)

      def self.upload(**options)
        lock = Mutex.new
        handler = nil
        lambda do |env, &block|
          lock.synchronize { handler ||= build_upload(options) }
          handler.call(env, &block)
        end
      end

      def self.build_upload(options)
        maker = upload_factory
        return maker.call(**options) if maker

        raise Bond::ConfigurationError,
              "No upload parser factory has been bonded. #{HINT} and call setUploadParserFactory()."
      end

      def self.set_uploads(env, field, files)
        env['molecule.uploads'] = (env['molecule.uploads'] || {}).merge(field => files)
      end

      def self.uploads(env, field = nil)
        entries = env&.fetch('molecule.uploads', nil) || {}
        field ? entries.fetch(field, []) : entries.values.flatten(1)
      end

      class TooLarge < StandardError; end

      # Preserve error metadata without exposing request fragments.
      class InvalidJson < StandardError
        attr_reader :status, :key

        def initialize(profile, large)
          if profile == :express
            @status = large ? 413 : 400
            @key = large ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest'
          end
          super('Invalid JSON request body.')
        end
      end

      # The global parser preserves raw JSON for webhook verification. Route-specific
      # JSON parsers only consume the media types selected by the route.
      class Parser
        UNITS = { 'b' => 1, 'kb' => 1024, 'mb' => 1024**2, 'gb' => 1024**3 }.freeze

        def initialize(profile: :express, global: true, limit: nil, strict: true, type: 'application/json')
          @profile = profile
          @global = global
          @limit = bytes(limit || (global ? '2mb' : '100kb'))
          @strict = strict
          @types = Array(type).map(&:downcase)
        end

        def call(env)
          type = env['CONTENT_TYPE'].to_s.partition(';').first.strip.downcase
          failure = parse(env, type) unless env.key?('molecule.body')
          return failure if failure

          yield
        end

        private

        def bytes(limit)
          match = /\A(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\z/i.match(limit.to_s)
          size = (match[1].to_f * UNITS.fetch((match[2] || 'b').downcase)).floor if match
          return size if size&.between?(1, (2**53) - 1)

          raise ArgumentError, 'Invalid request body limit.'
        end

        def parse(env, type)
          form = @global && type == 'application/x-www-form-urlencoded'
          consume(env, form, type)
        rescue TooLarge, JSON::ParserError, ArgumentError => e
          raise InvalidJson.new(@profile, e.is_a?(TooLarge)), cause: nil unless form

          form_error(e.is_a?(TooLarge))
        end

        def consume(env, form, type)
          if form
            env['molecule.body'] = parse_form(read(env))
          elsif @types.any? { |pattern| matches?(pattern, type) }
            env['molecule.body'] = parse_json(env, read(env))
          elsif @global || @profile == :hono
            env['molecule.body'] = {}
          end
          nil
        end

        def matches?(pattern, type)
          major, minor = pattern.split('/', 2)
          actual, sub = type.split('/', 2)
          return type == pattern unless minor && sub
          return false unless major == '*' || major == actual

          minor == '*' || minor == sub || suffix?(minor, sub)
        end

        def suffix?(minor, sub)
          minor.start_with?('*+') && sub.end_with?(minor[1..])
        end

        def read(env)
          raise TooLarge if env['CONTENT_LENGTH'].to_i > @limit

          stream = env['rack.input']
          read_stream(stream)
        end

        def read_stream(stream)
          data = String.new(encoding: Encoding::BINARY)
          while (chunk = stream&.read([16_384, @limit + 1 - data.bytesize].min))
            break if chunk.empty?

            data << chunk.b
            raise TooLarge if data.bytesize > @limit
          end
          data.force_encoding(Encoding::UTF_8).scrub
        end

        def parse_json(env, raw)
          return {} if raw.empty?

          env['molecule.raw_body'] = raw if @global
          raise JSON::ParserError if @strict && !raw.lstrip.start_with?('[', '{')

          JSON.parse(raw)
        end

        def parse_form(raw)
          raise TooLarge if raw.count('&') >= 100

          URI.decode_www_form(raw).each_with_object({}) do |(key, value), result|
            raise TooLarge if value.bytesize > 1024**2

            result[key] = decode(value)
          end
        end

        def decode(value)
          JSON.parse(value)
        rescue JSON::ParserError
          value
        end

        def form_error(large)
          key = large ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest'
          default = large ? 'The request is too large.' : 'Bad request.'
          body = { error: I18n.t(key, default:), errorKey: key }
          [large ? 413 : 400, { 'content-type' => 'application/json' }, [JSON.generate(body)]]
        end
      end
    end
  end
end
