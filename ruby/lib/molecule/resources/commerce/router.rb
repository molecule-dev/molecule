# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../logger'
require_relative 'support'

module Molecule
  module Resources
    module Commerce
      # Fail-closed admin authorizer checking session claims and optional permissions bond.
      module AdminAuth
        module_function

        def admin?(res, action:, resource:, check_permissions: true)
          session = Support.session_from(res)
          uid = Support.session_user_id(res)
          return false unless uid
          return true if claim_admin?(session, "#{resource}:#{action}")

          check_permissions && permission_allows?(uid, action, resource)
        end

        def claim_admin?(session, scoped_perm)
          return false unless session

          admin_role?(session) || permission_claim?(session['permissions'], scoped_perm)
        end

        def admin_role?(session)
          roles = session['roles']
          session['isAdmin'] == true || session['role'] == 'admin' || (roles.is_a?(Array) && roles.include?('admin'))
        end

        def permission_claim?(permissions, scoped_perm)
          permissions.is_a?(Array) && (permissions.include?('admin') || permissions.include?(scoped_perm))
        end

        def permission_allows?(uid, action, resource)
          provider = Bond.get(:permissions)
          return false unless provider.respond_to?(:can)

          !!provider.can("user:#{uid}", action, resource)
        rescue StandardError => e
          Logger.warn('Resource administrator permission check failed', { error: e })
          false
        end
      end

      # Route rate-limiting middleware mirroring rateLimitResourceRoute.
      module RateLimiter
        module_function

        def middleware(scope, actor_fn = nil)
          lambda do |req, res, nxt|
            limiter = Bond.get('rate-limit')
            return nxt.call unless limiter.respond_to?(:consume)

            key = bucket_key(scope, actor_fn&.call(res), req.ip)
            apply_limit(limiter, key, res, nxt)
          end
        end

        def bucket_key(scope, actor_id, ip)
          client = actor_id ? "actor:#{actor_id}" : "ip:#{ip || 'unknown'}"
          "resource:#{scope}:#{client}"
        end

        def apply_limit(limiter, key, res, nxt)
          result = consume(limiter, key)
          return nxt.call unless result

          write_headers(res, result)
          return nxt.call if result[:allowed]

          res.set_header('Retry-After', (result[:retryAfter] || 1).to_s)
          Support.send_error(res, 429, 'rateLimit.error.tooManyRequests',
                             'Too many requests. Please try again later.')
        end

        def consume(limiter, key)
          limiter.consume(key)
        rescue StandardError => e
          Logger.error('Rate limit could not be checked for resource route', { error: e })
          nil
        end

        def write_headers(res, result)
          res.set_header('RateLimit-Limit', result[:total].to_s)
          res.set_header('RateLimit-Remaining', result[:remaining].to_s)
          reset = result[:resetAt]
          res.set_header('RateLimit-Reset', reset.to_f.ceil.to_s) if reset
        end
      end

      # Express-style route dispatcher supporting params, middleware chains, and Rack calls.
      class Router
        attr_reader :routes

        def initialize
          @routes = []
        end

        %w[get post put patch delete].each do |verb|
          define_method(verb) do |pattern, *handlers, &block|
            stack = handlers + (block ? [block] : [])
            @routes << { method: verb.upcase, pattern: compile_pattern(pattern), raw: pattern, stack: }
          end
        end

        def mount_declarative(route_defs, handler_map, prefix: '')
          route_defs.each do |route|
            path = "#{prefix}#{route[:path]}"
            mws = Array(route[:middlewares]).filter_map { |name| handler_map[name] }
            handler = handler_map.fetch(route[:handler])
            public_send(route[:method], path, *mws, handler)
          end
        end

        def dispatch(req, res)
          route, matched_params = match_route(req.method, req.path)
          return res.status(404).json({ 'error' => 'Not found' }) unless route

          req.params = req.params.merge(matched_params)
          run_stack(route[:stack], 0, req, res)
          res
        end

        def call(env)
          req = rack_to_request(env)
          res = Response.new(locals: env['molecule.locals'] || {})
          dispatch(req, res)
          response_to_rack(res)
        end

        private

        def compile_pattern(pattern)
          return { regex: %r{\A/\z}, names: [] } if pattern == '/'

          names = []
          escaped = pattern.split('/').map { |seg| compile_segment(seg, names) }
          { regex: /\A#{escaped.join('/')}\z/, names: }
        end

        def compile_segment(seg, names)
          return Regexp.escape(seg) unless seg.start_with?(':')

          names << seg[1..]
          '([^/]+)'
        end

        def match_route(method, path)
          clean = path.empty? ? '/' : path
          @routes.each do |route|
            next unless route[:method] == method.to_s.upcase

            match = route[:pattern][:regex].match(clean)
            next unless match

            return [route, extract_params(route[:pattern][:names], match)]
          end
          [nil, {}]
        end

        def extract_params(names, match)
          names.each_with_index.to_h { |n, i| [n, URI.decode_www_form_component(match[i + 1])] }
        end

        def run_stack(stack, idx, req, res)
          return if res.sent? || idx >= stack.length

          handler = stack[idx]
          nxt = ->(err = nil) { err ? handle_error(err, res) : run_stack(stack, idx + 1, req, res) }
          invoke_handler(handler, req, res, nxt)
        end

        def invoke_handler(handler, req, res, nxt)
          [3, -1].include?(handler.arity) ? handler.call(req, res, nxt) : handler.call(req, res)
        end

        def handle_error(err, res)
          if Support.tagged_error?(err)
            return res.status(err.status_code).json({ 'error' => err.message, 'errorKey' => err.error_key })
          end

          status = err.respond_to?(:status_code) && err.status_code ? err.status_code : 500
          res.status(status).json({ 'error' => err.to_s })
        end

        def rack_to_request(env)
          query = URI.decode_www_form(env['QUERY_STRING'].to_s).to_h
          Request.new(method: env['REQUEST_METHOD'], path: env['PATH_INFO'], query:,
                      body: rack_body(env['rack.input']), headers: rack_headers(env), ip: env['REMOTE_ADDR'])
        end

        def rack_body(input)
          raw = input&.read
          raw && !raw.empty? ? JSON.parse(raw) : {}
        rescue JSON::ParserError => _e
          # An unreadable JSON body is passed to the route as empty input.
          {}
        end

        def rack_headers(env)
          env.each_with_object({}) do |(key, value), headers|
            headers[key.delete_prefix('HTTP_').downcase.tr('_', '-')] = value if key.start_with?('HTTP_')
          end
        end

        def response_to_rack(res)
          headers = { 'content-type' => 'application/json' }.merge(res.headers)
          body = if res.status_code == 204
                   []
                 else
                   [res.body.is_a?(String) ? res.body : JSON.generate(res.body)]
                 end
          [res.status_code, headers, body]
        end
      end
    end
  end
end
