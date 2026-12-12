# frozen_string_literal: true

module Molecule
  class Database
    # Reject ambiguous argument shapes before selecting a backend.
    module Guards
      UNSET = Object.new.freeze
      KEYS = %w[where orderBy limit offset select].freeze
      OPERATORS = '=, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null'
      FIND = 'findMany(table, options)'
      ARRAY = 'must be an ARRAY of { field, operator, value } conditions'
      OPTION_SHAPE = ' The object has a `where` key — that is the findMany options shape. findMany takes ' \
                     '{ where: [...] }; findOne, count, updateMany and deleteMany take the condition array itself.'
      SINGLE = ' It looks like a single condition or a key map. Pass an ARRAY of conditions, ' \
               "e.g. [{ field: 'status', operator: '=', value: 'active' }]."
      BARE = "#{FIND}: the second argument must be an options OBJECT like { where: [{ field, operator, value }] }, " \
             'not a bare condition array. findOne and count take the condition array itself; ' \
             'findMany wraps it in `where` — did you mean { where: [...] }?'.freeze
      HINT = ' The object looks like a single condition: conditions go in an ARRAY under `where`, ' \
             'e.g. { where: [{ field, operator, value }] }.'
      FILTER = ' Filters belong under `where`: { where: [{ field, operator, value }] }.'
      IGNORED = ' A filter is silently ignored unless it is under `where`; ' \
                'the options are where, orderBy, limit, offset and select.'

      class << self
        def conditions(where, label)
          raise TypeError, wrong_shape(where, label) unless where.is_a?(Array)

          where.each_with_index { |item, index| check(item, "#{label}[#{index}]") }
        end

        def options(input)
          raise TypeError, BARE if input.is_a?(Array)
          unless input.is_a?(Hash)
            raise TypeError, "#{FIND}: the second argument must be an object like { where: [...] } " \
                             "(or omitted); got #{shape(input)}."
          end

          validate_keys(input)
        end

        def validate_keys(input)
          data = input.transform_keys(&:to_s)
          unexpected(data.keys - KEYS)
          conditions(data['where'], "#{FIND}.where") if data.key?('where')
          ordering(data['orderBy']) if data.key?('orderBy')
          columns(data['select']) if data.key?('select')
        end

        private

        def wrong_shape(where, label)
          if where.equal?(UNSET)
            return "#{label} is required and #{ARRAY}; got undefined. Pass [] only when you mean to match every row."
          end
          return "#{label} #{ARRAY}; got #{shape(where)}." unless where.is_a?(Hash)

          hint = where.keys.map(&:to_s).include?('where') ? OPTION_SHAPE : SINGLE
          "#{label} #{ARRAY}, not an object.#{hint}"
        end

        def check(item, location)
          unless item.is_a?(Hash)
            raise TypeError, "#{location} must be an object like { field, operator, value }; got #{shape(item)}."
          end

          data = item.transform_keys(&:to_s)
          column(data.fetch('field', UNSET), "#{location}.field")
          op = data.fetch('operator', UNSET)
          return if name?(op)

          raise TypeError, "#{location}.operator must be one of: #{OPERATORS}; got #{shape(op)}."
        end

        def name?(value) = value.is_a?(String) && !value.empty?

        def column(value, label)
          return if name?(value)

          raise TypeError, "#{label} must be a non-empty column name string; got #{shape(value)}."
        end

        def columns(values)
          unless values.is_a?(Array)
            raise TypeError, "#{FIND}.select must be an ARRAY of column names; got #{shape(values)}."
          end

          values.each_with_index { |item, i| column(item, "#{FIND}.select[#{i}]") }
        end

        def ordering(values)
          unless values.is_a?(Array)
            raise TypeError, "#{FIND}.orderBy must be an ARRAY of { field, direction } objects; got #{shape(values)}."
          end

          values.each_with_index do |order, index|
            next if order.is_a?(Hash) && name?(order.transform_keys(&:to_s)['field'])

            raise TypeError,
                  "#{FIND}.orderBy[#{index}] must be an object like { field: 'createdAt', direction: 'desc' }."
          end
        end

        def unexpected(keys)
          return if keys.empty?

          list = keys.map { |key| %("#{key}") }.join(', ')
          raise TypeError, "#{FIND}: unknown option(s) #{list}.#{hint(keys)}"
        end

        def hint(keys)
          return HINT if keys.intersect?(%w[field operator value])

          keys.intersect?(%w[conditions filter filters]) ? FILTER : IGNORED
        end

        def shape(value)
          case value
          when UNSET then 'a undefined'
          when nil then 'null'
          when Array then 'an array'
          when String then 'a string'
          when Numeric then 'a number'
          when true, false then 'a boolean'
          else 'a non-plain object'
          end
        end
      end
    end
  end
end
