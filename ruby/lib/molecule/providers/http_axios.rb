# frozen_string_literal: true

require_relative '../http'

module Molecule
  module Providers
    # Axios-style instance defaults, interceptors and redacted errors over native HTTP.
    class HttpAxios < Molecule::HTTP::Client
      # Never attach the unredacted transport request to a raised exception.
      class Failure < Molecule::HTTP::Error
        attr_reader :code

        def initialize(message, code, request, response = nil)
          @code = code
          safe = redact(request)
          super(message, request: safe, response: response&.merge(request: safe))
        end

        def aborted? = code == 'ERR_CANCELED'
        def timeout? = code == 'ECONNABORTED'

        private

        def redact(options)
          safe = options.dup
          safe[:body] = '[REDACTED]' if safe.key?(:body)
          if safe[:headers]
            safe[:headers] = safe[:headers].to_h do |name, value|
              [name, name.to_s.casecmp?('authorization') ? '[REDACTED]' : value]
            end
          end
          safe
        end
      end

      def initialize(**defaults)
        super()
        @defaults = defaults
        @lock = Mutex.new
        @callbacks = { request: [], response: [], error: [] }
      end

      def create(**defaults) = self.class.new(**@defaults, **defaults)

      %i[request response error].each do |kind|
        define_method("add_#{kind}_interceptor") do |&block|
          @lock.synchronize { @callbacks[kind] << block }
          -> { @lock.synchronize { @callbacks[kind].delete(block) } }
        end
      end

      def request(url, **options)
        request = intercept(:request, options.merge(url: url))
        perform_request(request)
      end

      private

      def intercept(kind, value)
        @lock.synchronize { @callbacks.fetch(kind).dup }.reduce(value) { |memo, callback| callback.call(memo) }
      end

      def perform_request(request)
        response = @defaults[:instance] ? injected(request) : perform_raw(request)
        check_status(response, request)
        intercept(:response, response)
      rescue Failure => e
        raise intercept(:error, e), cause: nil
      end

      def injected(request)
        response = @defaults.fetch(:instance).request(**instance_options(request))
        headers = response.fetch(:headers).filter_map do |name, value|
          [name, Array(value).join(', ')] if value.is_a?(String) || value.is_a?(Array)
        end
        response.slice(:status, :statusText, :data).merge(request: request, headers: headers.to_h)
      end

      def instance_options(request)
        config = request.slice(:url, :headers, :params, :timeout, :baseURL, :signal, :responseType)
        config[:method] = request.fetch(:method, 'GET')
        config[:data] = request[:body] if request.key?(:body)
        config[:withCredentials] = request[:credentials] == 'include'
        if %w[manual error].include?(request[:redirect])
          config.merge!(maxRedirects: 0, fetchOptions: { redirect: request[:redirect] })
        end
        config
      end

      def perform_raw(request)
        options = transport_options(request)
        url = expand(request[:url], options)
        project(perform(url, options), options[:responseType], request)
      rescue Timeout::Error
        raise Failure.new("timeout of #{options[:timeout]}ms exceeded", 'ECONNABORTED', request)
      rescue Molecule::HTTP::AbortError
        raise Failure.new('canceled', 'ERR_CANCELED', request)
      rescue SystemCallError, SocketError => e
        raise system_failure(e, request)
      end

      def system_failure(error, request)
        Failure.new(error.message, error.class.name.split('::').last, request)
      end

      def transport_options(request)
        options = @defaults.merge(request)
        options[:headers] = @defaults.fetch(:headers, {}).merge(request.fetch(:headers, {}))
        options[:redirect] = 'manual' if options[:redirect] == 'error'
        options[:baseURL] = nil if request[:url].match?(%r{\Ahttps?://}i)
        options
      end

      def check_status(response, request)
        status = response.fetch(:status)
        return if status.between?(200, 299)

        code = status.between?(400, 499) ? 'ERR_BAD_REQUEST' : 'ERR_BAD_RESPONSE'
        raise Failure.new("Request failed with status code #{status}", code, request, response)
      end

      def query(params) = URI.encode_www_form(params)

      def serialize(body, headers)
        headers['content-type'] ||= 'application/x-www-form-urlencoded' if body.is_a?(String)
        super
      end

      def parse(body, type)
        return body.b if type == 'arraybuffer'
        return body.force_encoding('UTF-8') if %w[text blob].include?(type)

        JSON.parse(body, symbolize_names: true)
      rescue JSON::ParserError
        body
      end
    end
  end
end
