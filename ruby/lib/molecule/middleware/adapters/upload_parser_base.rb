# frozen_string_literal: true

require 'rack/multipart'
require_relative '../../analytics'
require_relative '../../bond'
require_relative '../../i18n'
require_relative '../body'
require_relative '../multipart'

module Molecule
  class Middleware
    module Adapters
      # Validation rules and cleanup helpers for Fastify/NestJS multipart upload parsers.
      module UploadChecks
        private

        def validate_fields(fields)
          return unless fields.size > @max_fields || fields.any? { |_, v| v.bytesize > @max_field_bytes }

          raise Body::Refusal.new(413, 'middleware.error.payloadTooLarge', 'The request is too large.')
        end

        def validate_required(files)
          return unless files.empty? && @options.fetch(:required, true)

          raise Body::Refusal.new(400, 'middleware.error.fileMissing',
                                  %(Send a file in the "#{@field}" field.), field: @field)
        end

        def store_file(storage, files, name, part)
          check_file_constraints(files, name, part)
          info = { filename: part[:filename], encoding: '7bit', mimeType: part[:type] }
          files << storage.upload(name, part.fetch(:tempfile), info)
        end

        def check_file_constraints(files, name, part)
          check_field_name(name)
          check_file_count(files)
          check_mime_type(part[:type])
          check_file_size(part.fetch(:tempfile).size)
        end

        def check_field_name(name)
          return if name == @field

          raise Body::Refusal.new(400, 'middleware.error.unexpectedFile',
                                  %(Send the file in the "#{@field}" field, not "#{name}".),
                                  field: name, expected: @field)
        end

        def check_file_count(files)
          return if files.size < @max_files

          raise Body::Refusal.new(413, 'middleware.error.tooManyFiles',
                                  "Too many files. The limit is #{@max_files}.", max: @max_files)
        end

        def check_mime_type(mime)
          return if UploadParser.accepts_type?(@options[:types], mime)

          allowed = Array(@options[:types]).join(', ')
          raise Body::Refusal.new(415, 'middleware.error.fileTypeNotAllowed',
                                  "This file type is not allowed. Allowed types: #{allowed}.", types: allowed)
        end

        def check_file_size(size)
          return if size <= @max_file_bytes

          limit = UploadParser.format_byte_limit(@max_file_bytes)
          raise Body::Refusal.new(413, 'middleware.error.fileTooLarge', "The file is larger than #{limit}.", limit:)
        end

        def discard(storage, files)
          files.each do |file|
            storage.abort_upload(file) if storage.respond_to?(:abort_upload)
            storage.delete_file(file[:id] || file['id']) if storage.respond_to?(:delete_file)
          rescue StandardError
            Molecule::Analytics.track_bond_failure(bond: @bond_name, operation: 'cleanup',
                                                   error: { name: 'StorageCleanupError' })
          end
        end

        def send_refusal(res, status, key, default, **values)
          res.status(status).json({ error: I18n.t(key, values.empty? ? nil : values, default:), errorKey: key })
        end

        def multipart_env(req, stream, budget)
          cl = req.headers['content-length'].to_s
          { 'CONTENT_TYPE' => req.headers['content-type'].to_s,
            'CONTENT_LENGTH' => (cl unless cl.empty?),
            'rack.input' => Body::BoundedInput.new(stream, budget) }.compact
        end
      end

      # Shared multipart upload parser for Fastify and NestJS body-parser bonds.
      class UploadParser
        include UploadChecks

        def self.format_byte_limit(bytes) = Body::Multipart.format_limit(bytes)
        def self.accepts_type?(types, mime_type) = Body::Multipart.accepts?(types, mime_type.to_s)

        def self.multipart_form_data?(content_type)
          value = content_type.is_a?(Array) ? content_type.first : content_type
          %r{\Amultipart/form-data(?:\s*;|\z)}i.match?(value.to_s)
        end

        def initialize(bond_name:, field:, storage:, **options)
          @bond_name = bond_name
          @field = field
          @storage_fn = storage
          @options = options
          @max_files = options.fetch(:maxFiles, 1)
          @max_file_bytes = options.fetch(:maxFileBytes, Body::DEFAULT_MAX_FILE_BYTES)
          @max_fields = options.fetch(:maxFields, Body::DEFAULT_MAX_FIELDS)
          @max_field_bytes = options.fetch(:maxFieldBytes, Body::DEFAULT_MAX_FIELD_BYTES)
        end

        def call(req, res, next_fn)
          return refuse_not_multipart(res) unless valid_content_type?(req)

          stream = resolve_unread_stream(req)
          return next_fn.call(already_read_error) unless stream

          storage = obtain_storage(next_fn)
          process_upload(req, res, next_fn, stream, storage) if storage
        end

        private

        def valid_content_type?(req) = req.headers && self.class.multipart_form_data?(req.headers['content-type'])

        def refuse_not_multipart(res)
          send_refusal(res, 415, 'middleware.error.notMultipart',
                       %(Send the file as multipart/form-data in the "#{@field}" field.), field: @field)
        end

        def resolve_unread_stream(req)
          stream = req.respond_to?(:raw) ? req.raw : nil
          return nil unless stream.respond_to?(:read)
          return nil if stream.respond_to?(:eof?) && stream.eof?

          stream
        end

        def already_read_error
          RuntimeError.new('The upload body was already read before the upload parser ran: ' \
                           'remove the other parser that reads multipart bodies on this route.')
        end

        def obtain_storage(next_fn)
          @storage_fn.call
        rescue StandardError => e
          Molecule::Analytics.track_bond_failure(bond: @bond_name, operation: 'storage',
                                                 error: { name: 'StorageConfigurationError' })
          next_fn.call(e)
          nil
        end

        def process_upload(req, res, next_fn, stream, storage)
          files = []
          fields = ingest_parts(req, stream, storage, files)
          attach_and_continue(req, res, next_fn, { storage:, fields:, files: })
        rescue Body::Refusal => e
          discard(storage, files)
          send_refusal(res, e.status, e.key, e.message, **e.values)
        rescue StandardError => e
          discard(storage, files)
          handle_storage_error(res, next_fn, e)
        end

        def ingest_parts(req, stream, storage, files)
          fields, uploads = parse_parts(req, stream)
          validate_fields(fields)
          uploads.each { |name, part| store_file(storage, files, name, part) }
          validate_required(files)
          fields
        end

        def parse_parts(req, stream)
          pairs = Rack::Multipart.parse_multipart(multipart_env(req, stream, byte_budget), Rack::Multipart::ParamList)
          raise EOFError unless pairs

          pairs.partition { |_, value| value.is_a?(String) }
        rescue Body::TooLarge
          raise Body::Refusal.new(413, 'middleware.error.payloadTooLarge', 'The request is too large.')
        rescue EOFError, Rack::BadRequest
          raise Body::Refusal.new(400, 'middleware.error.badRequest', 'Bad request.')
        end

        def byte_budget
          (@max_files * @max_file_bytes) + (@max_fields * @max_field_bytes) + ((@max_files + @max_fields + 1) * 16_384)
        end

        def attach_and_continue(req, res, next_fn, state)
          req.body = state[:fields].to_h
          req.uploads[@field] = state[:files] if req.respond_to?(:uploads)
          if res.respond_to?(:once)
            res.once('finish') { discard(state[:storage], state[:files]) if (res.status_code || 200) >= 400 }
          end
          next_fn.call
        end

        def handle_storage_error(res, next_fn, error)
          if storage_refusal?(error)
            return send_refusal(res, error.status, error.error_key, error.message, **(error.values || {}))
          end

          Molecule::Analytics.track_bond_failure(bond: @bond_name, operation: 'upload',
                                                 error: { name: 'StorageUploadError' })
          next_fn.call(error)
        end

        def storage_refusal?(error)
          error.respond_to?(:status) && error.status.is_a?(Integer) && (400..499).cover?(error.status) &&
            error.respond_to?(:error_key) && error.error_key.is_a?(String) && !error.error_key.empty?
        end
      end
    end
  end
end
