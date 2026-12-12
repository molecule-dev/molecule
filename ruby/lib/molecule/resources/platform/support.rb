# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../../bond'
require_relative '../../i18n'

module Molecule
  module Resources
    module Platform
      # Minimal HTTP request object matching the Express/Molecule handler contract.
      class Request
        attr_reader :params, :query, :body, :headers, :method, :path

        def initialize(params: {}, query: {}, body: {}, headers: {}, **meta)
          @params = stringify_keys(params)
          @query = stringify_keys(query)
          @body = body
          @headers = headers.transform_keys { |k| k.to_s.downcase }
          @method = meta.fetch(:method, 'GET').to_s.upcase
          @path = meta.fetch(:path, '/').to_s
          @listeners = Hash.new { |h, k| h[k] = [] }
        end

        def on(event, &block)
          @listeners[event.to_s] << block if block
        end

        def emit(event)
          @listeners[event.to_s].each(&:call)
        end

        private

        def stringify_keys(hash)
          return {} unless hash.is_a?(Hash)

          hash.transform_keys(&:to_s)
        end
      end

      # Minimal HTTP response collector supporting JSON, 204, headers, and SSE writes.
      class Response
        attr_reader :locals, :status_code, :headers, :body, :chunks

        def initialize(locals: {})
          @locals = locals.transform_keys(&:to_sym)
          @status_code = 200
          @headers = {}
          @body = nil
          @chunks = []
          @ended = false
          @listeners = Hash.new { |h, k| h[k] = [] }
        end

        def status(code)
          @status_code = code
          self
        end

        def set_header(name, value)
          @headers[name.to_s] = value.to_s
        end

        def flush_headers = nil

        def json(data)
          @body = data
          @ended = true
          self
        end

        def write(chunk)
          @chunks << chunk.to_s
        end

        def end_response
          @ended = true
          self
        end

        def ended? = @ended

        def on(event, &block)
          @listeners[event.to_s] << block if block
        end

        def emit(event)
          @listeners[event.to_s].each(&:call)
        end
      end

      # Thin DataStore/Pool accessor via Molecule::Bond without registering eager expect_bond hooks.
      module Store
        module_function

        def store = Bond.require(:datastore)
        def pool = Bond.get(:database)
        def pool? = pool.respond_to?(:query)
        def query(text, values = nil) = pool.query(text, values)
        def find_by_id(table, id) = store.find_by_id(table, id)
        def find_one(table, where) = store.find_one(table, where)
        def find_many(table, options = {}) = store.find_many(table, options)
        def count(table, where = []) = store.count(table, where)
        def create(table, data) = store.create(table, data)
        def update_by_id(table, id, data) = store.update_by_id(table, id, data)
        def update_many(table, where, data) = store.update_many(table, where, data)
        def delete_by_id(table, id) = store.delete_by_id(table, id)
        def delete_many(table, where) = store.delete_many(table, where)

        def with_transaction(&)
          return yield unless pool? && pool.respond_to?(:transaction)
          return Molecule::Database.with_transaction(&) if defined?(Molecule::Database) &&
                                                           Molecule::Database.respond_to?(:with_transaction)

          yield
        end
      end

      # Shared HTTP helpers for session extraction, error envelopes, and pagination.
      module HttpHelpers
        MAX_LIST_LIMIT = 500
        ISO_UTC_RE = /\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z\z/
        UUID_RE = /\A[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\z/i

        module_function

        def session_map(res)
          session = res.locals[:session]
          session.is_a?(Hash) ? session.transform_keys(&:to_s) : nil
        end

        def session_user_id(res)
          user_id = session_map(res)&.fetch('userId', nil)
          user_id.is_a?(String) && !user_id.empty? ? user_id : nil
        end

        def error_json(res, status, key, fallback)
          message = Molecule::I18n.t(key, default: fallback)
          res.status(status).json({ 'error' => message, 'errorKey' => key })
        end

        def unauthorized_json(res, key: 'resource.error.unauthorized', fallback: 'Unauthorized.')
          error_json(res, 401, key, fallback)
        end

        def parse_int(raw)
          return nil if raw.nil?

          match = raw.to_s.match(/\A\s*([+-]?\d+)/)
          match ? match[1].to_i : nil
        end

        def parse_limit(raw, default_val: 20, max: MAX_LIST_LIMIT)
          parsed = parse_int(raw)
          value = parsed.nil? || parsed.zero? ? default_val : parsed
          value.clamp(1, max)
        end

        def parse_offset(raw, max: nil)
          parsed = parse_int(raw)
          value = parsed.nil? || parsed.zero? ? 0 : parsed
          max ? value.clamp(0, max) : value
        end

        def iso_now(time = Time.now)
          time.getutc.iso8601(3)
        end

        def stringify_row(row)
          return nil unless row.is_a?(Hash)

          row.transform_keys(&:to_s)
        end
      end

      # Fail-closed session admin claim checks shared by trash and version-history.
      module AdminClaims
        module_function

        def admin?(res, permission)
          session = HttpHelpers.session_map(res)
          return false unless session && present_str?(session['userId'])
          return true if session['isAdmin'] == true || session['role'] == 'admin'
          return true if includes_any?(session['roles'], ['admin'])

          includes_any?(session['permissions'], ['admin', permission])
        end

        def present_str?(val) = val.is_a?(String) && !val.empty?

        def includes_any?(list, candidates)
          list.is_a?(Array) && list.intersect?(candidates)
        end
      end

      # Zod-4-compatible input validators returning `{ ok: true, data: ... }` or `{ ok: false, error: ... }`.
      module Validation
        module_function

        def type_label(value)
          case value
          when nil then 'null'
          when String then 'string'
          when Numeric then 'number'
          when Array then 'array'
          when Hash then 'object'
          else 'boolean'
          end
        end

        def check_object(input)
          return nil if input.is_a?(Hash)

          ": Invalid input: expected object, received #{type_label(input)}"
        end

        def invalid_type(key, expected, val)
          "#{key}: Invalid input: expected #{expected}, received #{type_label(val)}"
        end

        def string_field(map, key, issues, min: nil, max: nil)
          return issues << "#{key}: Invalid input: expected string, received undefined" unless map.key?(key)

          val = map[key]
          return issues << invalid_type(key, 'string', val) unless val.is_a?(String)

          check_string_bounds(key, val, issues, min:, max:)
        end

        def check_string_bounds(key, val, issues, min:, max:)
          len = val.encode('UTF-16LE').bytesize / 2
          issues << "#{key}: Too small: expected string to have >=#{min} characters" if min && len < min
          issues << "#{key}: Too big: expected string to have <=#{max} characters" if max && len > max
          val
        end

        def optional_nullable_string(map, key, issues, max: nil)
          return unless map.key?(key) && !map[key].nil?

          val = map[key]
          return issues << invalid_type(key, 'string', val) unless val.is_a?(String)

          check_string_bounds(key, val, issues, min: nil, max:)
        end

        def enum_field(map, key, choices, issues, optional: false)
          return nil if optional && !map.key?(key)

          val = map[key]
          return val if choices.include?(val)

          opts = choices.map { |c| %("#{c}") }.join('|')
          issues << "#{key}: Invalid option: expected one of #{opts}"
          nil
        end

        def optional_record(map, key, issues)
          return nil unless map.key?(key)

          val = map[key]
          return val if val.is_a?(Hash)

          issues << "#{key}: Invalid input: expected record, received #{type_label(val)}"
          nil
        end

        def optional_nullable_datetime(map, key, issues)
          return nil unless map.key?(key) && !map[key].nil?

          val = map[key]
          return issues << invalid_type(key, 'string', val) unless val.is_a?(String)
          return val if valid_iso_utc?(val)

          issues << "#{key}: Invalid ISO datetime"
          nil
        end

        def valid_iso_utc?(val)
          return false unless HttpHelpers::ISO_UTC_RE.match?(val)

          Time.iso8601(val)
          true
        rescue ArgumentError
          false
        end

        def optional_positive_int(map, key, issues, max: nil)
          return nil unless map.key?(key) && !map[key].nil?

          val = map[key]
          return issues << invalid_type(key, 'number', val) unless val.is_a?(Numeric)
          return issues << "#{key}: Invalid input: expected int, received number" unless integer_value?(val)

          check_int_bounds(key, val.to_i, issues, max)
        end

        def integer_value?(val)
          val.is_a?(Integer) || (val.finite? && val == val.to_i)
        end

        def check_int_bounds(key, num, issues, max)
          issues << "#{key}: Too small: expected number to be >0" if num <= 0
          issues << "#{key}: Too big: expected number to be <=#{max}" if max && num > max
          num
        end

        def json_value?(val)
          case val
          when String, Numeric, true, false, nil then true
          when Array then val.all? { |item| json_value?(item) }
          when Hash then val.all? { |k, v| k.is_a?(String) && json_value?(v) }
          else false
          end
        end

        def finish(issues, data)
          issues.empty? ? { ok: true, data: } : { ok: false, error: issues.join(', ') }
        end
      end
    end
  end
end
