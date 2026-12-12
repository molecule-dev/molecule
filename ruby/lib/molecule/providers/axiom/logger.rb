# frozen_string_literal: true

require_relative '../analytics'

module Molecule
  module Providers
    class Axiom
      # Mirror selected log levels, preserving the original arguments for the local logger.
      class Logger
        extend Forwardable

        def_delegators :@ingester, :enabled?, :flush, :shutdown

        def initialize(inner: Molecule::Logger::Console, level: :info, fields_mode: :json, **)
          @inner = inner
          @minimum = Molecule::Logger::LEVELS.index(level.to_sym)
          @json = fields_mode.to_sym == :json
          @ingester = Ingester.new(**)
        end

        Molecule::Logger::LEVELS.take(5).each_with_index do |level, priority|
          define_method(level) do |*args|
            @inner&.public_send(level, *args)
            next unless enabled? && priority >= @minimum

            message, fields = self.class.split(args)
            event = { kind: 'log', level:, message: }
            event[:fields] = @json ? Serializer.dump(fields) : fields unless fields.empty?
            @ingester.ingest(event)
          end
        end

        def self.split(args)
          words, rest = args.partition { |v| [String, Numeric, TrueClass, FalseClass].any? { |t| v.is_a?(t) } }
          errors, rest = rest.partition { |v| v.is_a?(Exception) }
          words << errors.first.message if words.empty? && errors.size == 1
          [words.join(' '), collect_fields(rest, errors)]
        end

        def self.collect_fields(rest, errors)
          hashes, extra = rest.partition { |v| v.is_a?(Hash) }
          fields = hashes.reduce({}, :merge)
          fields[:error] = errors.first if errors.size == 1
          fields[:errors] = errors if errors.size > 1
          fields[:args] = extra unless extra.empty?
          fields
        end
      end
    end
  end
end
