# frozen_string_literal: true

require 'json'
require 'uri'
require_relative 'mock_server_router'

module Molecule
  module Testing
    module MockServer
      # In-memory collection overlay and demo-persona helpers for FixtureFetch.
      module FixtureFetchHelpers
        DEFAULT_FIXTURE_AUTH_ENDPOINTS = {
          currentUser: %w[/api/users/me /api/auth/me /api/auth/profile /api/me].freeze,
          login: %w[/api/users/log-in /api/users/login /api/auth/login].freeze,
          register: %w[/api/users /api/auth/register /api/users/sign-up /api/users/signup].freeze,
          logout: %w[/api/users/log-out /api/users/logout /api/auth/logout].freeze,
          refresh: %w[/api/auth/refresh /api/users/refresh].freeze
        }.freeze

        DEFAULT_PERSONA = {
          'id' => 'preview-user', 'name' => 'Alex Morgan',
          'username' => 'alexmorgan', 'email' => 'alex@example.com', 'role' => 'admin'
        }.freeze

        module_function

        def deep_clone(obj)
          Marshal.load(Marshal.dump(obj))
        end

        def records_array?(val)
          val.is_a?(Array) && val.all?(Hash)
        end

        def as_collection(body)
          return { items: deep_clone(body), wrap: ->(items) { items } } if records_array?(body)
          return nil unless body.is_a?(Hash)

          key = find_collection_key(body)
          return nil unless key

          wrap = lambda do |items|
            out = body.merge(key => items)
            out['total'] = items.length if body.key?('total')
            out
          end
          { items: deep_clone(body[key]), wrap: }
        end

        def find_collection_key(body)
          keys = body.keys.select { |k| records_array?(body[k]) }
          %w[data items results].find { |k| keys.include?(k) } || (keys.length == 1 ? keys.first : nil)
        end

        def record_matches_id?(record, id)
          (!record['id'].nil? && record['id'].to_s == id) || (!record['slug'].nil? && record['slug'].to_s == id)
        end

        def blank_like(record)
          record.each_with_object({}) do |(key, val), out|
            out[key] = [] if val.is_a?(Array)
            out[key] = deep_clone(val) if val.is_a?(Hash)
          end
        end

        def default_persona(fixtures)
          endpoints = States.fetch(fixtures, :endpoints) || []
          %w[/api/users /api/members /api/profiles /api/team].each do |path|
            first = first_persona_record(endpoints, path)
            return deep_clone(first) if first
          end
          deep_clone(DEFAULT_PERSONA)
        end

        def first_persona_record(endpoints, path)
          entry = persona_entry(endpoints, path)
          col = entry ? as_collection(States.fetch(entry[1], :successResponse)) : nil
          first = col&.dig(:items, 0)
          first if first && (first['email'] || first['name'] || first['username'])
        end

        def persona_entry(endpoints, path)
          endpoints.find do |_, fix|
            ep = States.fetch(fix, :endpoint)
            States.fetch(ep, :method) == 'GET' && States.fetch(ep, :path).to_s.downcase == path
          end
        end

        def parse_body(raw)
          return {} if raw.nil?
          return raw if raw.is_a?(Hash)
          return {} unless raw.is_a?(String)

          parsed = JSON.parse(raw)
          parsed.is_a?(Hash) ? parsed : {}
        rescue JSON::ParserError
          URI.decode_www_form(raw).to_h
        end
      end

      # Demo authentication session handlers included into FixtureFetchClient.
      module FixtureFetchAuth
        private

        def answer_auth(method, lower)
          return current_user_response if method == 'GET' && auth_match?(:currentUser, lower)
          return login_response(lower) if method == 'POST' && login_like?(lower)
          return logout_response if method == 'POST' && auth_match?(:logout, lower)

          nil
        end

        def auth_match?(key, lower)
          (@auth[key] || @auth[key.to_s] || []).any? { |path| path.downcase == lower }
        end

        def login_like?(lower)
          auth_match?(:login, lower) || auth_match?(:register, lower) || auth_match?(:refresh, lower)
        end

        def current_user_response
          return { status: 401, body: { 'error' => 'Unauthorized' } } unless @signed_in

          { status: 200, body: @persona.merge('user' => @persona) }
        end

        def login_response(lower)
          return { status: 401, body: { 'error' => 'Unauthorized' } } if auth_match?(:refresh, lower) && !@signed_in

          update_session(true)
          body = { 'user' => @persona, 'accessToken' => 'static-preview-token', 'token' => 'static-preview-token' }
          { status: 200, body: }
        end

        def logout_response
          update_session(false)
          { status: 200, body: {} }
        end

        def update_session(val)
          @signed_in = val
          @on_session_change&.call(val)
        end
      end

      # Stateful collection CRUD overlay helpers included into FixtureFetchClient.
      module FixtureFetchOverlay
        private

        def answer_overlay(method, pathname, raw_body)
          lower = pathname.downcase
          if method == 'GET' && @lists.key?(lower) && (col = collection_for(pathname))
            return { status: 200, body: col[:wrap].call(col[:items]) }
          end
          if method == 'POST' && @lists.key?(lower) && (col = collection_for(pathname))
            return create_in_overlay(col, pathname, raw_body)
          end

          answer_detail_overlay(method, pathname, raw_body)
        end

        def answer_detail_overlay(method, pathname, raw_body)
          detail = split_detail(pathname)
          return nil unless detail && (col = collection_for(detail[:list]))

          idx = col[:items].index { |rec| FixtureFetchHelpers.record_matches_id?(rec, detail[:id]) }
          return nil unless idx

          return { status: 200, body: col[:items][idx] } if method == 'GET'
          return update_in_overlay(col, idx, raw_body) if %w[PUT PATCH].include?(method)
          return delete_in_overlay(col, idx, pathname, detail[:list]) if method == 'DELETE'

          nil
        end

        def update_in_overlay(col, idx, raw_body)
          merged = col[:items][idx].merge(FixtureFetchHelpers.parse_body(raw_body))
                                   .merge('id' => col[:items][idx]['id'], 'updatedAt' => @now.call.utc.iso8601(3))
          col[:items][idx] = merged
          { status: 200, body: merged }
        end

        def delete_in_overlay(col, idx, pathname, list_path)
          col[:items].delete_at(idx)
          if answers_with_list?('DELETE', pathname, list_path)
            return { status: 200, body: col[:wrap].call(col[:items]) }
          end

          { status: 204, body: nil }
        end

        def create_in_overlay(col, pathname, raw_body)
          created = build_new_record(col[:items][0] || {}, raw_body)
          col[:items].unshift(created)
          body = answers_with_list?('POST', pathname, pathname) ? col[:wrap].call(col[:items]) : created
          { status: 201, body: }
        end

        def build_new_record(template, raw_body)
          stamp = @now.call.utc.iso8601(3)
          FixtureFetchHelpers.blank_like(template)
                             .merge(FixtureFetchHelpers.parse_body(raw_body))
                             .merge('id' => next_id(template), 'createdAt' => stamp, 'updatedAt' => stamp)
        end

        def next_id(template)
          seq = @seq
          @seq += 1
          ms = (Time.now.to_f * 1000).to_i
          template['id'].is_a?(Numeric) ? ms + seq : "preview-#{ms.to_s(36)}-#{seq}"
        end

        def collection_for(list_path)
          key = list_path.downcase
          return @collections[key] if @collections.key?(key)

          route = @lists[key]
          body = route ? States.fetch(route[:fixture], :successResponse) : nil
          @collections[key] = route ? FixtureFetchHelpers.as_collection(body) : nil
        end

        def split_detail(pathname)
          cut = pathname.rindex('/')
          return nil unless cut&.positive?

          list = pathname[0...cut]
          return nil unless @lists.key?(list.downcase)

          { list:, id: Router.decode_param(pathname[(cut + 1)..]) }
        end

        def answers_with_list?(method, pathname, list_path)
          matched = Router.match_fixture_route(@routes, method, pathname)
          write_body = fixture_success_body(matched&.dig(:route, :fixture))
          list_body = fixture_success_body(@lists[list_path.downcase]&.fetch(:fixture, nil))
          write_body.is_a?(Hash) && list_body.is_a?(Hash) && !write_body.empty? &&
            write_body.keys.sort == list_body.keys.sort
        end

        def fixture_success_body(fixture)
          fixture ? States.fetch(fixture, :successResponse) : nil
        end
      end

      # Stateful fetch-compatible fixture responder with write overlay and demo auth.
      class FixtureFetchClient
        include FixtureFetchAuth
        include FixtureFetchOverlay

        attr_reader :persona

        def initialize(options, real_fetch = nil)
          @api_prefix = States.fetch(options, :apiPrefix) || '/api'
          @origin = States.fetch(options, :origin) || 'http://localhost'
          @now = States.fetch(options, :now) || -> { Time.now.utc }
          @seq = 0
          init_session(options, real_fetch)
          init_routes(States.fetch(options, :fixtures), States.fetch(options, :persona))
        end

        def signed_in?
          @signed_in
        end

        def call(input, init = {})
          req = parse_request(input, init || {})
          return @real_fetch.call(input, init) if req.nil? && @real_fetch
          return nil if req.nil?

          resp = answer(req[:method], req[:pathname], req[:body])
          to_response(resp)
        end

        private

        def init_session(options, real_fetch)
          @auth = FixtureFetchHelpers::DEFAULT_FIXTURE_AUTH_ENDPOINTS.merge(States.fetch(options, :auth) || {})
          @on_session_change = States.fetch(options, :onSessionChange)
          @real_fetch = real_fetch
          signed = States.fetch(options, :signedIn)
          @signed_in = signed.nil? || signed
        end

        def init_routes(fixtures, persona_opt)
          @routes = Router.compile_fixture_routes(States.fetch(fixtures, :endpoints))
          @lists = index_list_routes
          @collections = {}
          @persona = persona_opt || FixtureFetchHelpers.default_persona(fixtures)
        end

        def index_list_routes
          @routes.each_with_object({}) do |route, lists|
            lower = route[:path].downcase
            next unless route[:method] == 'GET' && route[:paramNames].empty? && !lists.key?(lower)
            next unless Router.match_fixture_route(@routes, 'GET', route[:path])&.dig(:route).equal?(route)

            lists[lower] = route
          end
        end

        def parse_request(input, init)
          uri = URI.join(@origin, input.to_s)
          return nil unless matching_api_uri?(uri)

          pathname = uri.path.sub(%r{/+\z}, '')
          { method: (States.fetch(init, :method) || 'GET').to_s.upcase,
            pathname: pathname.empty? ? '/' : pathname, body: States.fetch(init, :body) }
        rescue URI::InvalidURIError
          nil
        end

        def matching_api_uri?(uri)
          "#{uri.scheme}://#{uri.host}#{explicit_port(uri)}" == @origin &&
            (uri.path == @api_prefix || uri.path.start_with?("#{@api_prefix}/"))
        end

        def explicit_port(uri)
          default = uri.scheme == 'https' ? 443 : 80
          uri.port && uri.port != default ? ":#{uri.port}" : ''
        end

        def answer(method, pathname, raw_body)
          auth_resp = answer_auth(method, pathname.downcase)
          return auth_resp if auth_resp

          overlay_resp = answer_overlay(method, pathname, raw_body)
          return overlay_resp if overlay_resp

          answer_router(method, pathname, raw_body)
        end

        def answer_router(method, pathname, raw_body)
          match = Router.match_fixture_route(@routes, method, pathname)
          return Router.unmatched_fixture_response(method) unless match

          resp = Router.fixture_response(match[:route][:fixture], match[:route][:method], { state: 'success' })
          if %w[POST PUT PATCH].include?(method) && resp[:body].is_a?(Hash)
            return { status: resp[:status], body: resp[:body].merge(FixtureFetchHelpers.parse_body(raw_body)) }
          end

          resp
        end

        def to_response(resp)
          headers = { 'x-static-preview' => 'true' }
          return { status: resp[:status], headers:, body: nil } if resp[:body].nil? || resp[:status] == 204

          { status: resp[:status], headers: headers.merge('content-type' => 'application/json'), body: resp[:body] }
        end
      end
    end
  end
end
