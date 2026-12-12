# frozen_string_literal: true

require 'rack/multipart'
require 'rack/utils'
require_relative 'body'

module Molecule
  class Middleware
    module Body
      # Keep the per-request byte budget even when Content-Length is missing.
      class BoundedInput
        def initialize(stream, remaining)
          @stream = stream
          @remaining = remaining
        end

        def read(size, buffer = nil)
          chunk = @stream.read([size, @remaining + 1].min, buffer)
          @remaining -= chunk.bytesize if chunk
          raise TooLarge if @remaining.negative?

          chunk
        end
      end

      # A storage provider may refuse an upload with a localized client error.
      class Refusal < StandardError
        attr_reader :status, :key, :values

        def initialize(status, key, message, **values)
          super(message)
          @status = status
          @key = key
          @values = values
        end

        def response
          payload = { error: I18n.t(key, values, default: message), errorKey: key }
          [status, { 'content-type' => 'application/json' }, [JSON.generate(payload)]]
        end
      end

      # Translate multipart refusals at the boundary, before invoking the route.
      module UploadRules
        private

        def validate_fields(fields)
          too_large if fields.size > @fields || fields.any? { |_, value| value.bytesize > @field_size }
        end

        def too_large
          refuse(413, 'payloadTooLarge', 'The request is too large.')
        end

        def missing
          refuse(400, 'fileMissing', %(Send a file in the "#{@field}" field.), field: @field)
        end

        def validate_name(name)
          return if name == @field

          message = %(Send the file in the "#{@field}" field, not "#{name}".)
          refuse(400, 'unexpectedFile', message, expected: @field, field: name)
        end

        def validate_type(mime)
          return if Multipart.accepts?(@options[:types], mime.to_s)

          allowed = @options[:types].join(', ')
          refuse(415, 'fileTypeNotAllowed', "This file type is not allowed. Allowed types: #{allowed}.", allowed:)
        end

        def validate_size(size)
          return if size <= @file_size

          limit = Multipart.format_limit(@file_size)
          refuse(413, 'fileTooLarge', "The file is larger than #{limit}.", limit:)
        end

        def refuse(status, name, message, **)
          raise Refusal.new(status, "middleware.error.#{name}", message, **)
        end
      end

      # Consume file IOs synchronously. A failed request retains no still-owned uploads.
      class Multipart
        include UploadRules

        def self.accepts?(types, mime)
          return true if !types || types.empty?

          declared = mime.partition(';').first.strip.downcase
          types.any? do |item|
            pattern = item.strip.downcase
            pattern.end_with?('/*') ? declared.start_with?(pattern.chop) : pattern == declared
          end
        end

        def self.format_limit(bytes)
          return "#{bytes} B" if bytes < 1024

          unit = bytes >= 1024**2 ? 2 : 1
          size = bytes.fdiv(1024**unit).round(1).to_s.delete_suffix('.0')
          "#{size} #{unit == 2 ? 'MB' : 'KB'}"
        end

        def initialize(field:, storage:, **options)
          @field = field
          @storage = storage
          @options = options
          @files = options.fetch(:maxFiles, 1)
          @file_size = options.fetch(:maxFileBytes, DEFAULT_MAX_FILE_BYTES)
          @fields = options.fetch(:maxFields, DEFAULT_MAX_FIELDS)
          @field_size = options.fetch(:maxFieldBytes, DEFAULT_MAX_FIELD_BYTES)
        end

        def call(env, &)
          storage = @storage.call
          files = []
          failure = receive(env, storage, files)
          return failure if failure

          Body.set_uploads(env, @field, files)
          respond(env, storage, files, &)
        end

        private

        def respond(env, storage, files)
          response = yield
          discard(storage, listed(env, files)) if response.first >= 400
          response
        rescue StandardError
          discard(storage, listed(env, files))
          raise
        end

        def listed(env, files)
          Body.uploads(env, @field).select { |file| files.any? { |stored| stored.equal?(file) } }
        end

        def discard(storage, files)
          files.each do |file|
            storage.delete_file(file.fetch(:id))
          rescue StandardError => e
            Bond.logger.warn('upload cleanup failed', { error: e.class.name })
          end
        end

        def receive(env, storage, files)
          ingest(env, storage, files)
          nil
        rescue Refusal => e
          discard(storage, files)
          e.response
        rescue StandardError
          discard(storage, files)
          raise
        end

        def ingest(env, storage, files)
          fields, uploads = parts(env)
          validate_fields(fields)
          uploads.each { |name, part| store(storage, files, name, part) }
          missing if files.empty? && @options.fetch(:required, true)
          env['molecule.body'] = fields.to_h
        end

        def parts(env)
          check_type(env)
          copy = env.merge('rack.input' => BoundedInput.new(env.fetch('rack.input'), budget))
          pairs = Rack::Multipart.parse_multipart(copy, Rack::Multipart::ParamList)
          raise EOFError unless pairs

          env['rack.tempfiles'] = copy['rack.tempfiles']
          pairs.partition { |_, value| value.is_a?(String) }
        rescue TooLarge
          too_large
        rescue EOFError, Rack::BadRequest
          refuse(400, 'badRequest', 'Bad request.')
        end

        def budget
          (@files * @file_size) + (@fields * @field_size) + ((@files + @fields + 1) * 16_384)
        end

        def check_type(env)
          return if %r{\Amultipart/form-data(?:;|\z)}i.match?(env['CONTENT_TYPE'])

          refuse(415, 'notMultipart', %(Send the file as multipart/form-data in the "#{@field}" field.), field: @field)
        end

        def store(storage, files, name, part)
          validate_name(name)
          if files.size >= @files
            refuse(413, 'tooManyFiles', "Too many files. The limit is #{@files}.",
                   maxFiles: @files)
          end
          validate_type(part[:type])
          stream = part.fetch(:tempfile)
          validate_size(stream.size)
          info = { filename: part[:filename], encoding: '7bit', mimeType: part[:type] }
          files << storage.upload(name, stream, info)
        end
      end
    end
  end
end
