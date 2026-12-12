# frozen_string_literal: true

require 'net/http'
require 'json'
require 'timeout'
require_relative 'bond'
require_relative 'http_signal'

module Molecule
  # The unbonded default client and fetch bond share the same wire transport.
  module HTTP
    # HTTP status or timeout with the originating request metadata.
    class Error < StandardError
      attr_reader :response, :request

      def initialize(message, request:, response: nil)
        @response = response
        @request = request
        super(message)
      end

      def timeout? = response.nil?
    end

    # Stop reading oversized responses without buffering the rest of the stream.
    class ResponseLimit < StandardError
      attr_reader :status, :headers

      def initialize(response)
        @status = response.code.to_i
        @headers = response.each_header.to_h
        super('Hosted response exceeded the size limit.')
      end
    end

    # Limit redirects, drop sensitive cross-origin headers, and apply one timeout to the chain.
    module Transport
      private

      def send_request(uri, method, headers, body, limits)
        raise ArgumentError, 'Unsupported URL' unless uri.is_a?(URI::HTTP) && !uri.userinfo

        request = Net::HTTPGenericRequest.new(method, !body.nil?, method != 'HEAD', uri.request_uri, headers)
        request.body = body
        Net::HTTP.start(uri.hostname, uri.port, @proxy, use_ssl: uri.scheme == 'https') do |http|
          limits ? bounded_request(http, request, limits) : http.request(request)
        end
      end

      def bounded_request(http, request, limits)
        http.request(request) do |response|
          success = response.is_a?(Net::HTTPSuccess)
          limit = limits.fetch(success ? :success : :error)
          response.body = consume_body(response, limit, success && limits[:on_chunk])
        end
      end

      def consume_body(response, limit, stream)
        body = +''.b
        size = 0
        response.read_body do |chunk|
          size += chunk.bytesize
          raise ResponseLimit, response if size > limit
          next if chunk.empty?

          stream ? stream.call(chunk) : body << chunk
        end
        body
      end

      def exchange(uri, method, headers, body, options)
        redirect = options[:redirect]
        21.times do
          response = send_request(uri, method, headers, body, options[:response_limits])
          return response if redirect == 'manual' || !redirect?(response)

          raise ArgumentError, 'fetch failed' if redirect == 'error'

          uri = next_uri(uri, response, headers)
          method, body = redirected_body(response.code, method, body, headers)
        end
        raise ArgumentError, 'fetch failed'
      end

      def redirect?(response)
        %w[301 302 303 307 308].include?(response.code) && response['location']
      end

      def next_uri(uri, response, headers)
        target = uri + response['location']
        if uri.origin != target.origin
          headers.delete_if do |key, _|
            %w[authorization proxy-authorization cookie host].include?(key.downcase)
          end
        end
        target
      end

      def redirected_body(code, method, body, headers)
        post = %w[301 302].include?(code) && method == 'POST'
        return [method, body] unless post || (code == '303' && method != 'HEAD')

        headers.delete_if { |key, _| key.downcase.start_with?('content-') }
        ['GET', nil]
      end
    end

    # Request and response projection for the core HTTP interface.
    class Client
      include Transport

      def initialize(use_env_proxy: false)
        @proxy = use_env_proxy ? :ENV : nil
      end

      def request(url, **options)
        full = expand(url, options)
        metadata = request_info(full, options)
        response = perform(full, options)
        result = project(response, options[:responseType], metadata)
        return result if response.is_a?(Net::HTTPSuccess)

        raise Error.new("HTTP #{response.code}: #{response.message}", request: metadata, response: result)
      rescue Timeout::Error, AbortError => e
        raise if e.is_a?(AbortError) && !options[:timeout]

        timeout_error(options, metadata)
      end

      %i[get delete].each do |verb|
        define_method(verb) { |url, **options| request(url, **options, method: verb.to_s.upcase) }
      end

      %i[post put patch].each do |verb|
        define_method(verb) { |url, body = nil, **options| request(url, **options, method: verb.to_s.upcase, body:) }
      end

      private

      def timeout_error(options, metadata)
        raise Error.new("Request timed out after #{options[:timeout]}ms", request: metadata)
      end

      def request_info(full, _options) = { url: full }

      def query(params)
        params.map { |key, value| "#{HTTP.encode(key)}=#{HTTP.encode(value)}" }.join('&')
      end

      def expand(url, options)
        full = options[:baseURL].to_s + url
        params = query(options.fetch(:params, {}))
        return full if params.empty?

        full + (full.include?('?') ? '&' : '?') + params
      end

      def perform(full, options)
        headers = options.fetch(:headers, {}).transform_keys { |key| key.to_s.downcase }
        body = serialize(options[:body], headers)
        with_signal(options) do
          exchange(URI(full), options.fetch(:method, 'GET'), headers, body, options)
        end
      end

      def with_signal(options, &block)
        signal = options[:signal]
        duration = duration_for(options)
        Timeout.timeout(duration.positive? ? duration : nil) { signal ? signal.run(&block) : block.call }
      end

      def duration_for(options) = options[:timeout].to_f / 1000

      def serialize(body, headers)
        if body.is_a?(String)
          headers['content-type'] ||= 'text/plain;charset=UTF-8'
          body
        elsif body.is_a?(Hash) || body.is_a?(Array)
          headers['content-type'] ||= 'application/json'
          JSON.generate(body)
        end
      end

      def project(response, type, metadata)
        { status: response.code.to_i, statusText: response.message, headers: response.each_header.to_h,
          data: parse(response.body.to_s, type), request: metadata }
      end

      def parse(body, type)
        return body.force_encoding('UTF-8') if type == 'text'

        JSON.parse(body, symbolize_names: true)
      rescue JSON::ParserError
        nil
      end
    end

    DEFAULT = Client.new

    class << self
      def encode(value) = URI::DEFAULT_PARSER.escape(value.to_s, /[^a-zA-Z0-9_.!~*'()-]/)
      def client = Bond.get('http-client') || DEFAULT
      def client? = Bond.bonded?('http-client')

      def client=(value)
        Bond.bond('http-client', value)
      end

      %i[get post put patch delete request].each do |verb|
        define_method(verb) { |*args, **kwargs| client.public_send(verb, *args, **kwargs) }
      end
    end
  end
end
