# frozen_string_literal: true

require 'json'
require 'stringio'
require 'uri'
require_relative '../middleware/adapters/cookie_parser_base'

module Molecule
  module Infrastructure
    # Framework-neutral HTTP request, response, and router runtime shared by server defaults.
    module ServerExchange
      NO_BODY_STATUSES = [204, 205, 304].freeze

      # Adapted Molecule request supporting raw stream reads, params, query, headers, and cookies.
      class Request
        attr_accessor :method, :url, :original_url, :path, :headers, :params, :query,
                      :body, :raw_body, :cookies, :signed_cookies, :secret, :ip, :raw, :uploads

        def initialize(**options)
          @method = (options[:method] || 'GET').to_s.upcase
          @url = (options[:url] || '/').to_s
          @original_url = @url
          @path = @url.split('?', 2).first
          @headers = (options[:headers] || {}).transform_keys { |k| k.to_s.downcase }
          init_payload(options)
        end

        def on(event, &block) = (@listeners[event.to_s] ||= []) << block
        def emit(event) = (@listeners.delete(event.to_s) || []).each(&:call)

        def self.parse_query(raw_url)
          _, query = raw_url.split('?', 2)
          return {} unless query

          URI.decode_www_form(query).each_with_object({}) do |(name, value), out|
            out[name] = out.key?(name) ? Array(out[name]) + [value] : value
          end
        end

        private

        def init_payload(options)
          @params = {}
          @query = self.class.parse_query(@url)
          @body = options[:body]
          raw = options[:raw]
          @raw = raw.is_a?(String) ? StringIO.new(raw) : raw
          @ip = options[:ip]
          @uploads = {}
          @listeners = {}
        end
      end

      # Event and header/cookie mutation helpers mixed into ResourceResponse.
      module ResponseControls
        def headers_sent? = @sent

        def once(event, &block)
          return unless %w[finish close].include?(event.to_s) && block

          @finish_emitted ? block.call : @finish_listeners << block
        end
        alias on once

        def emit_finish
          return if @finish_emitted

          @finish_emitted = true
          @finish_listeners.slice!(0..).each(&:call)
        end

        def clear_cookies = @cookies.clear
        def set(map) = map.each { |name, value| set_header(name, value) }
        def set_header(name, value) = @headers[name.to_s.downcase] = value
        def get_header(name) = @headers[name.to_s.downcase]
        def remove_header(name) = @headers.delete(name.to_s.downcase)

        def cookie(name, value, options = {})
          secret = @request&.secret
          @cookies << Middleware::Adapters::CookieParserBase.serialize_cookie(name, value, options, secret)
        end

        def clear_cookie(name, options = {})
          cookie(name, '', options.merge(maxAge: nil, expires: Time.at(0.001).utc))
        end
      end

      # Molecule response collecting status, headers, Set-Cookie values, buffered/streamed body.
      class ResourceResponse
        include ResponseControls

        attr_reader :locals, :headers, :cookies, :status_code, :sent, :body

        def initialize(request = nil)
          @request = request
          @locals = {}
          @headers = {}
          @cookies = []
          @status_code = 200
          @body = nil
          @chunks = nil
          init_flags
        end

        def status(code)
          unless code.is_a?(Integer) && (200..599).cover?(code)
            raise RangeError, 'Resource response status must be an integer from 200 to 599.'
          end

          @status_code = code
          self
        end

        def json(payload)
          set_header('content-type', 'application/json; charset=utf-8')
          send(JSON.generate(payload))
        end

        def send(payload = nil)
          return if @finished

          assign_payload(payload)
          end_response
        end

        def end(chunk = nil)
          return if @finished

          apply_end_chunk(chunk) unless chunk.nil?
          @finished = true
          @sent = true
          emit_finish
        end
        alias end_response end

        def flush_headers
          return if @sent

          @chunks = []
          @sent = true
        end

        def write?(chunk)
          return false if @finished

          flush_headers
          @chunks << chunk.to_s
          true
        end
        alias write write?

        def finalize(head: false)
          out_headers = @headers.dup
          out_headers['set-cookie'] = @cookies.dup unless @cookies.empty?
          return finalize_no_body(out_headers) if NO_BODY_STATUSES.include?(@status_code)

          payload = @chunks ? @chunks.join : @body
          out_headers['content-length'] ||= payload.bytesize.to_s if payload.is_a?(String)
          { status: @status_code, headers: out_headers, body: head ? nil : payload }
        end

        private

        def init_flags
          @finished = false
          @sent = false
          @finish_listeners = []
          @finish_emitted = false
        end

        def assign_payload(payload)
          if payload.nil?
            @body = nil
          elsif payload.is_a?(String)
            @headers['content-type'] ||= 'text/html; charset=utf-8'
            @body = payload
          else
            @headers['content-type'] = 'application/json; charset=utf-8'
            @body = JSON.generate(payload)
          end
        end

        def apply_end_chunk(chunk)
          @chunks ? @chunks << chunk.to_s : @body = chunk.to_s
        end

        def finalize_no_body(out_headers)
          out_headers.delete('content-type')
          out_headers.delete('content-length') unless @status_code == 204 && out_headers['content-length'] == '0'
          { status: @status_code, headers: out_headers, body: nil }
        end
      end

      # Pattern matcher for :param paths with optional trailing slash normalization.
      module PathMatcher
        module_function

        def normalize(path)
          text = path.to_s
          return '/' if text.empty? || text == '/'

          cleaned = text.start_with?('/') ? text : "/#{text}"
          cleaned.length > 1 ? cleaned.chomp('/') : cleaned
        end

        def join(prefix, path)
          base = normalize(prefix)
          tail = normalize(path)
          return tail if base == '/'
          return base if tail == '/'

          "#{base}#{tail}"
        end

        def match(pattern, actual_path)
          p_segs = split_segments(pattern)
          a_segs = split_segments(actual_path)
          return nil unless p_segs.length == a_segs.length

          extract_params(p_segs, a_segs)
        end

        def extract_params(pattern_segments, actual_segments)
          params = {}
          pattern_segments.zip(actual_segments).each do |expected, actual|
            return nil unless match_segment?(expected, actual, params)
          end
          params
        end

        def match_segment?(expected, actual, params)
          return expected == actual unless expected.start_with?(':')

          params[expected[1..]] = URI.decode_www_form_component(actual)
          true
        end

        def split_segments(path)
          norm = normalize(path)
          norm == '/' ? [] : norm.delete_prefix('/').split('/')
        end
      end

      # Composable Molecule router supporting middleware chains, HTTP verbs, and sub-routers.
      class Router
        attr_reader :operations

        def initialize
          @operations = []
        end

        def use(*handlers, prefix: nil, &block)
          list = handlers.flatten.compact
          list << block if block
          @operations << { kind: :use, prefix: prefix ? PathMatcher.normalize(prefix) : nil, handlers: list }
          self
        end

        def on(method, path, *handlers, &block)
          list = handlers.flatten.compact
          list << block if block
          methods = Array(method).map { |m| m.to_s.upcase }
          @operations << { kind: :route, methods:, path: PathMatcher.normalize(path), handlers: list }
          self
        end

        %w[get post put patch delete head options].each do |verb|
          define_method(verb) { |path, *handlers, &block| on(verb.upcase, path, *handlers, &block) }
        end

        def route(prefix, child)
          @operations << { kind: :mount, prefix: PathMatcher.normalize(prefix), child: }
          self
        end

        def compile(base_prefix = '/', inherited = [])
          active = inherited.dup
          routes = []
          @operations.each { |operation| apply_op(operation, base_prefix, active, routes) }
          routes
        end

        def handle(req, res, next_fn = nil)
          req_path = request_path(req)
          matched = find_route(req.method.to_s.upcase, req_path)
          return next_fn&.call unless matched

          apply_params(req, matched[:path], req_path)
          ChainRunner.run?(matched[:handlers], req, res)
        end

        private

        def request_path(req)
          req.respond_to?(:path) ? req.path.to_s : req.original_url.to_s.split('?').first.to_s
        end

        def find_route(method, req_path)
          compile.find { |rt| rt[:methods].include?(method) && PathMatcher.match(rt[:path], req_path) }
        end

        def apply_params(req, route_path, req_path)
          req.params&.merge!(PathMatcher.match(route_path, req_path)) if req.respond_to?(:params)
        end

        def apply_op(operation, base_prefix, active, routes)
          case operation[:kind]
          when :use then active.concat(operation[:handlers])
          when :mount
            routes.concat(operation[:child].compile(PathMatcher.join(base_prefix, operation[:prefix]), active))
          when :route
            routes << { methods: operation[:methods], path: PathMatcher.join(base_prefix, operation[:path]),
                        handlers: active + operation[:handlers] }
          end
        end
      end

      # Carries non-Exception errors forwarded through next(err) without losing their type.
      class ForwardedError < StandardError
        attr_reader :payload

        def initialize(payload)
          @payload = payload
          super(payload.to_s)
        end
      end

      # Executes an ordered middleware chain and returns whether a response was sent.
      module ChainRunner
        module_function

        def run?(handlers, req, res)
          handlers.each do |handler|
            return true if res.sent

            error = invoke_one(handler, req, res)
            raise ForwardedError, error unless error.nil?
            return true if res.sent
          end
          false
        end

        def invoke_one(handler, req, res)
          forwarded_error = nil
          next_fn = ->(err = nil) { forwarded_error = err unless err.nil? }
          handler.call(req, res, next_fn)
          forwarded_error
        end
      end
    end
  end
end
