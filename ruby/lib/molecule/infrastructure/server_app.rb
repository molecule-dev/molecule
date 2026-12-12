# frozen_string_literal: true

require_relative '../bond'
require_relative '../middleware/body'
require_relative '../middleware/cookies'
require_relative '../middleware/cors'
require_relative 'server_errors'
require_relative 'server_exchange'

module Molecule
  module Infrastructure
    # Route matching and middleware pipeline dispatch helpers for ServerApp.
    module ServerDispatch
      private

      def build_request(options)
        headers = options[:headers] || {}
        effective_ip = resolve_ip(headers, options[:ip])
        req = ServerExchange::Request.new(**options, ip: effective_ip)
        req.ip = @client_address.call(req) if @client_address
        req
      end

      def resolve_ip(headers, ip)
        return ip unless @trust_proxy

        forwarded = headers.transform_keys { |k| k.to_s.downcase }['x-forwarded-for']
        forwarded ? forwarded.to_s.split(',').first.to_s.strip : ip
      end

      def dispatch(req, res)
        middlewares, route, params = resolve_pipeline(req)
        req.params = params if params
        run_pipeline(req, res, middlewares, route)
      rescue ServerExchange::ForwardedError => e
        handle_error(e.payload, req, res)
      rescue StandardError => e
        handle_error(e, req, res)
      end

      def resolve_pipeline(req)
        global_mw = collect_middlewares(@router.operations, req.path)
        matched = find_route(@router.compile, req.method, req.path)
        return [global_mw, nil, nil] unless matched

        [global_mw, matched[:route], matched[:params]]
      end

      def collect_middlewares(operations, path)
        operations.each_with_object([]) do |op, list|
          next unless op[:kind] == :use
          next if op[:prefix] && !path_matches_prefix?(path, op[:prefix])

          list.concat(op[:handlers])
        end
      end

      def path_matches_prefix?(path, prefix)
        norm = ServerExchange::PathMatcher.normalize(path)
        norm == prefix || norm.start_with?("#{prefix}/")
      end

      def find_route(routes, method, path)
        routes.each do |route|
          next unless verb_matches?(route[:methods], method)

          params = ServerExchange::PathMatcher.match(route[:path], path)
          return { route:, params: } if params
        end
        nil
      end

      def verb_matches?(methods, method)
        methods.include?(method) || (method == 'HEAD' && methods.include?('GET'))
      end

      def run_pipeline(req, res, middlewares, route)
        return if ServerExchange::ChainRunner.run?(middlewares, req, res)

        if route
          route_only = route[:handlers].reject { |h| middlewares.any? { |m| m.equal?(h) } }
          return if ServerExchange::ChainRunner.run?(route_only, req, res)
        end
        handle_not_found(req, res) unless res.sent
      end

      def handle_not_found(req, res)
        return @not_found_handler.call(req, res) if @not_found_handler

        res.status(404).send('404 Not Found')
      end

      def handle_error(error, req, res)
        return @error_handler.call(error, req, res) if @error_handler

        ServerErrors.send_sanitized_error(error, req, res, source: :hono)
      end
    end

    # In-process HTTP application container supporting middleware, sub-routers, and inject().
    class ServerApp
      include ServerDispatch

      attr_accessor :keep_alive_timeout, :headers_timeout, :trust_proxy, :listening, :closed
      attr_reader :settings, :lifecycle, :server_hooks_ran

      def initialize(error_handler: nil, not_found_handler: nil, client_address: nil, trust_proxy: nil)
        @router = ServerExchange::Router.new
        @error_handler = error_handler
        @not_found_handler = not_found_handler
        @client_address = client_address
        @trust_proxy = trust_proxy
        init_runtime_state
      end

      def disable(key) = @settings[key.to_s] = false
      def get_setting(key) = @settings[key.to_s]
      def set_setting(key, value) = @settings[key.to_s] = value
      def use(*handlers, prefix: nil, &) = @router.use(*handlers, prefix:, &)
      def route(prefix, child) = @router.route(prefix, child)
      def on_listen(&block) = @before_listen << block
      def on_close(&block) = @on_close << block
      def close_idle_connections = nil
      def close_all_connections = nil

      %w[get post put patch delete head options].each do |verb|
        define_method(verb) { |path, *handlers, &block| @router.on(verb.upcase, path, *handlers, &block) }
      end

      def listen(_port = 0)
        @listening = true
        @server_hooks_ran = true
        @before_listen.each(&:call)
        self
      end

      def close
        @closed = true
        @listening = false
        @on_close.each(&:call)
        nil
      end

      def inject(**options)
        req = build_request(options)
        res = ServerExchange::ResourceResponse.new(req)
        dispatch(req, res)
        res.finalize(head: req.method == 'HEAD')
      end

      private

      def init_runtime_state
        @settings = { 'x-powered-by' => true }
        @listening = false
        @closed = false
        @keep_alive_timeout = 5_000
        @headers_timeout = 60_000
        @before_listen = []
        @on_close = []
        @server_hooks_ran = false
      end
    end

    # Adapts bonded Rack-style or (req, res, next) middleware for ServerApp pipelines.
    module MiddlewareBridge
      module_function

      def adapt(middleware)
        lambda do |req, res, next_fn|
          next middleware.call(req, res, next_fn) if three_arg?(middleware)

          invoke_rack(middleware, req, res, next_fn)
        end
      end

      def three_arg?(middleware)
        target = middleware.respond_to?(:call) ? middleware.method(:call) : nil
        target && (target.arity >= 3 || target.arity <= -3)
      end

      def invoke_rack(middleware, req, res, next_fn)
        env = to_rack_env(req)
        continued, response = call_rack(middleware, env)
        sync_from_env(req, env)
        apply_rack_outcome(res, response, continued, next_fn)
      rescue Middleware::Body::InvalidJson => e
        raise unless e.status && e.key

        next_fn.call({ statusCode: e.status, errorKey: e.key, message: e.message })
      end

      def call_rack(middleware, env)
        continued = false
        response = middleware.call(env) do
          continued = true
          [200, {}, []]
        end
        [continued, response]
      end

      def to_rack_env(req)
        env = rack_headers_env(req)
        env['molecule.body'] = req.body unless req.body.nil?
        env['molecule.cookies'] = req.cookies unless req.cookies.nil?
        env
      end

      def rack_headers_env(req)
        headers = req.headers || {}
        { 'REQUEST_METHOD' => req.method, 'PATH_INFO' => req.path,
          'CONTENT_TYPE' => headers['content-type'].to_s, 'CONTENT_LENGTH' => headers['content-length'].to_s,
          'HTTP_COOKIE' => headers['cookie'].to_s, 'HTTP_ORIGIN' => headers['origin'],
          'HTTP_ACCESS_CONTROL_REQUEST_HEADERS' => headers['access-control-request-headers'],
          'rack.input' => req.raw }
      end

      def sync_from_env(req, env)
        req.body = env['molecule.body'] if env.key?('molecule.body')
        req.raw_body = env['molecule.raw_body'] if env.key?('molecule.raw_body')
        req.cookies = env['molecule.cookies'] if env.key?('molecule.cookies')
        req.signed_cookies = env['molecule.signed_cookies'] if env.key?('molecule.signed_cookies')
      end

      def apply_rack_outcome(res, response, continued, next_fn)
        status, headers, body = response
        headers.each { |name, value| res.set_header(name, value) }
        return next_fn.call if continued

        res.status(status).send(body.join)
      end
    end
  end
end
