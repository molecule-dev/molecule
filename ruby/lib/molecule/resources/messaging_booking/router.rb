# frozen_string_literal: true

require 'json'
require 'uri'
require_relative 'support'

module Molecule
  module Resources
    module MessagingBooking
      # Express-style route dispatcher supporting path params, middleware chains, and Rack calls.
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

        def dispatch(req, res)
          route, matched_params = match_route(req.method, req.path)
          return res.status(404).json({ 'error' => 'Not found' }) unless route

          req.params = req.params.merge(matched_params)
          run_stack(route[:stack], 0, req, res)
          res
        end

        def mount_declarative(routes, handler_map)
          routes.each do |route|
            middleware = Array(route[:middlewares]).filter_map { |name| handler_map[name] }
            public_send(route[:method], route[:path], *middleware, handler_map.fetch(route[:handler]))
          end
          self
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
          verb = method.to_s.upcase
          clean = path.empty? ? '/' : path
          @routes.each do |route|
            next unless route[:method] == verb

            match = route[:pattern][:regex].match(clean)
            return [route, extract_params(route[:pattern][:names], match)] if match
          end
          [nil, {}]
        end

        def extract_params(names, match)
          names.each_with_index.to_h { |name, idx| [name, URI.decode_www_form_component(match[idx + 1])] }
        end

        def run_stack(stack, idx, req, res)
          return if res.sent? || idx >= stack.length

          handler = stack[idx]
          next_fn = ->(err = nil) { err ? handle_next_error(err, res) : run_stack(stack, idx + 1, req, res) }
          invoke_handler(handler, req, res, next_fn)
        end

        def invoke_handler(handler, req, res, next_fn)
          if [-1, 3].include?(handler.arity)
            handler.call(req, res, next_fn)
          else
            handler.call(req, res)
          end
        end

        def handle_next_error(err, res)
          if err.is_a?(CodedError)
            res.status(err.status_code || 500).json({ 'error' => err.message, 'errorKey' => err.code }.compact)
          else
            res.status(500).json({ 'error' => err.to_s })
          end
        end

        def rack_to_request(env)
          query = URI.decode_www_form(env['QUERY_STRING'].to_s).to_h
          raw_body = env['rack.input']&.read
          parsed = raw_body && !raw_body.empty? ? JSON.parse(raw_body) : {}
          Request.new(method: env['REQUEST_METHOD'], path: env['PATH_INFO'], query:, body: parsed)
        rescue JSON::ParserError => _e
          # An unreadable JSON body is passed to the route as empty input.
          Request.new(method: env['REQUEST_METHOD'], path: env['PATH_INFO'], query:, body: {})
        end

        def response_to_rack(res)
          headers = { 'content-type' => 'application/json' }.merge(res.headers)
          body = res.status_code == 204 ? [] : [JSON.generate(res.body)]
          [res.status_code, headers, body]
        end
      end
    end
  end
end
