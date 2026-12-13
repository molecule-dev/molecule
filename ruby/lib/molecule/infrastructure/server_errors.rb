# frozen_string_literal: true

require 'json'
require_relative '../core/error_tracking'
require_relative '../logger'

module Molecule
  module Infrastructure
    # Classifies Molecule-tagged errors and known framework body-parser client errors.
    module ErrorClassification
      EXPRESS_CLIENT_ERRORS = {
        'entity.parse.failed' => { statusCode: 400, errorKey: 'middleware.error.badRequest', message: 'Bad request.' },
        'request.aborted' => { statusCode: 400, errorKey: 'middleware.error.badRequest', message: 'Bad request.' },
        'entity.too.large' => { statusCode: 413, errorKey: 'middleware.error.payloadTooLarge',
                                message: 'The request is too large.' },
        'encoding.unsupported' => { statusCode: 415, errorKey: 'middleware.error.badRequest',
                                    message: 'Unsupported content encoding.' },
        'charset.unsupported' => { statusCode: 415, errorKey: 'middleware.error.badRequest',
                                   message: 'Unsupported charset.' }
      }.freeze

      FASTIFY_CLIENT_ERRORS = {
        'FST_ERR_CTP_INVALID_JSON_BODY' => { statusCode: 400, errorKey: 'middleware.error.badRequest',
                                             message: 'Bad request.' },
        'FST_ERR_CTP_EMPTY_JSON_BODY' => { statusCode: 400, errorKey: 'middleware.error.badRequest',
                                           message: 'Bad request.' },
        'FST_ERR_CTP_BODY_TOO_LARGE' => { statusCode: 413, errorKey: 'middleware.error.payloadTooLarge',
                                          message: 'The request is too large.' },
        'FST_ERR_CTP_INVALID_MEDIA_TYPE' => { statusCode: 415, errorKey: 'middleware.error.badRequest',
                                              message: 'Unsupported media type.' },
        'entity.parse.failed' => { statusCode: 400, errorKey: 'middleware.error.badRequest', message: 'Bad request.' },
        'entity.too.large' => { statusCode: 413, errorKey: 'middleware.error.payloadTooLarge',
                                message: 'The request is too large.' }
      }.freeze

      module_function

      def classify(error, profile: :express)
        extract_tagged(error, strict_range: profile != :express) || classify_client_code(error, profile)
      end

      def extract_tagged(error, strict_range:)
        status, key, msg = read_tagged_fields(error)
        return nil unless valid_status?(status, strict_range:) && valid_key?(key, strict_range:)

        { statusCode: status, errorKey: key, message: msg.is_a?(String) ? msg : 'Error' }
      end

      def read_tagged_fields(error)
        return read_hash_fields(error) if error.is_a?(Hash)

        read_object_fields(error)
      end

      def read_hash_fields(hash)
        [hash[:statusCode] || hash['statusCode'], hash[:errorKey] || hash['errorKey'],
         hash[:message] || hash['message']]
      end

      def read_object_fields(obj)
        status = read_any(obj, :status_code, :statusCode)
        key = read_any(obj, :error_key, :errorKey)
        [status, key, obj.respond_to?(:message) ? obj.message : nil]
      end

      def read_any(obj, primary, fallback)
        return obj.public_send(primary) if obj.respond_to?(primary)

        obj.public_send(fallback) if obj.respond_to?(fallback)
      end

      def valid_status?(status, strict_range:)
        strict_range ? (status.is_a?(Integer) && (400..599).cover?(status)) : status.is_a?(Numeric)
      end

      def valid_key?(key, strict_range:)
        key.is_a?(String) && (!strict_range || !key.empty?)
      end

      def classify_client_code(error, profile)
        return nil if profile == :hono

        table = profile == :fastify ? FASTIFY_CLIENT_ERRORS : EXPRESS_CLIENT_ERRORS
        lookup_code(error, table, include_code: profile == :fastify)
      end

      def lookup_code(error, table, include_code:)
        keys = include_code ? %i[code type] : %i[type]
        keys.each do |field|
          val = read_field(error, field)
          return table[val] if val.is_a?(String) && table.key?(val)
        end
        nil
      end

      def read_field(error, name)
        return error[name] || error[name.to_s] if error.is_a?(Hash)

        error.public_send(name) if error.respond_to?(name)
      end
    end

    # Shared security headers and sanitized error writers across server defaults.
    module ServerErrors
      SECURITY_HEADERS = {
        'X-Content-Type-Options' => 'nosniff',
        'X-Frame-Options' => 'DENY',
        'X-XSS-Protection' => '0',
        'Referrer-Policy' => 'strict-origin-when-cross-origin',
        'Content-Security-Policy' => "frame-ancestors 'none'"
      }.freeze
      HSTS_HEADER = 'max-age=31536000; includeSubDomains; preload'
      UNAUTHORIZED_RE = /\AUnauthorized\.?\z/

      module_function

      def classify_tagged_error(error, profile: :express) = ErrorClassification.classify(error, profile:)

      def apply_security_headers(res, production:)
        SECURITY_HEADERS.each { |name, value| res.set_header(name, value) }
        res.set_header('Strict-Transport-Security', HSTS_HEADER) if production
      end

      def send_express_error(error, req, res)
        return send_express_unauthorized(error, res) if unauthorized_string?(error)

        tagged = classify_tagged_error(error, profile: :express)
        return send_tagged(tagged, res) if tagged

        Logger.error(error)
        ErrorTracking.capture_exception(error, tags: { source: 'express' },
                                               request: { method: req.method, url: req.original_url })
        res.status(500).json({ error: 'Internal Server Error' }) unless res.headers_sent?
      end

      def send_sanitized_error(error, req, res, source:)
        return if res.sent

        strip_sensitive_headers(res)
        return send_sanitized_unauthorized(error, res) if unauthorized_string?(error)

        tagged = classify_tagged_error(error, profile: source.to_sym)
        return send_tagged(tagged, res) if tagged

        send_internal_error(req, res, source:)
      end

      def unauthorized_string?(error) = error.is_a?(String) && UNAUTHORIZED_RE.match?(error)

      def send_express_unauthorized(error, res)
        return if res.headers_sent?

        res.status(401)
        res.send(error)
      end

      def send_sanitized_unauthorized(error, res)
        res.set_header('content-type', 'text/html; charset=utf-8')
        res.status(401).send(error)
      end

      def send_tagged(tagged, res)
        Logger.warn(tagged[:message], { errorKey: tagged[:errorKey] }) if tagged[:statusCode] >= 500
        return if res.headers_sent?

        res.status(tagged[:statusCode]).json({ error: tagged[:message], errorKey: tagged[:errorKey] })
      end

      def send_internal_error(req, res, source:)
        Logger.error('An API request failed.')
        ErrorTracking.capture_exception(RuntimeError.new('An API request failed.'),
                                        tags: { source: source.to_s },
                                        request: { method: req.method, url: req.path })
        res.set_header('content-type', 'application/json; charset=utf-8')
        res.status(500).send('{"error":"Internal Server Error"}')
      end

      def strip_sensitive_headers(res)
        %w[authorization set-cookie content-length].each { |h| res.remove_header(h) if res.respond_to?(:remove_header) }
        res.clear_cookies if res.respond_to?(:clear_cookies)
      end
    end
  end
end
