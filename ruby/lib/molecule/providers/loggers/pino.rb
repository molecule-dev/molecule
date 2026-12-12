# frozen_string_literal: true

require 'json'
require 'socket'
require 'time'
require_relative 'format'

module Molecule
  module Providers
    module Loggers
      # Structured JSON logger matching @molecule/api-logger-pino's variadic bridge and child bindings.
      class Pino
        LEVEL_NUMBERS = {
          trace: 10, debug: 20, info: 30, warn: 40, error: 50, silent: Float::INFINITY
        }.freeze

        @default_mutex = Mutex.new
        @default = nil

        class << self
          def create_logger(**) = new(**)

          def default
            @default_mutex.synchronize do
              @default ||= new(level: :trace, pretty: ENV.fetch('NODE_ENV', nil) != 'production')
            end
          end

          def create_child_logger(bindings) = default.child(bindings)

          def reset_default
            @default_mutex.synchronize { @default = nil }
          end
        end

        def initialize(level: :trace, name: nil, pretty: false, destination: nil, **extra)
          @level = (level || :trace).to_sym
          @threshold = LEVEL_NUMBERS.fetch(@level)
          @name = name
          @pretty = pretty && destination.nil?
          @destination = destination || $stdout
          @bindings = (extra[:bindings] || {}).dup
        end

        def child(bindings)
          self.class.new(level: @level, name: @name, pretty: @pretty,
                         destination: @destination, bindings: @bindings.merge(bindings))
        end

        %i[trace debug info warn error].each do |severity|
          define_method(severity) do |*args|
            emit(severity, args)
            nil
          end
        end

        private

        def emit(severity, args)
          return if args.empty? || LEVEL_NUMBERS.fetch(severity) < @threshold

          obj, msg = bridge_args(args)
          record = build_record(severity, obj, msg)
          @destination.write(@pretty ? format_pretty(severity, record) : "#{JSON.generate(record)}\n")
        end

        def bridge_args(args)
          return [args[0], nil] if args.length == 1
          return [args[1], args[0]] if string_and_mergeable?(args)
          return [args[0], Format.format_args(args[1..])] if Format.mergeable?(args[0])

          [nil, Format.format_args(args)]
        end

        def string_and_mergeable?(args)
          args.length == 2 && args[0].is_a?(String) && Format.mergeable?(args[1])
        end

        def build_record(severity, obj, msg)
          record = base_record(severity)
          apply_payload(record, obj, msg)
          record
        end

        def base_record(severity)
          record = { level: LEVEL_NUMBERS.fetch(severity), time: (Time.now.to_f * 1000).to_i,
                     pid: Process.pid, hostname: Socket.gethostname }
          record[:name] = @name if @name
          record.merge(@bindings)
        end

        def apply_payload(record, obj, msg)
          case obj
          when Exception then apply_exception(record, obj, msg)
          when Hash then apply_hash(record, obj, msg)
          when String then record[:msg] = obj
          when nil then record[:msg] = msg unless msg.nil?
          else record[:msg] = Format.format_one(obj)
          end
        end

        def apply_exception(record, error, msg)
          record[:err] = Format.serialize_error(error)
          record[:msg] = msg || error.message
        end

        def apply_hash(record, hash, msg)
          record.merge!(Format.serialize_error_keys(hash))
          record[:msg] = msg unless msg.nil?
        end

        def format_pretty(severity, record)
          stamp = Time.at(record[:time] / 1000.0).strftime('%H:%M:%S')
          extras = record.except(:level, :time, :pid, :hostname, :msg)
          suffix = extras.empty? ? '' : " #{JSON.generate(extras)}"
          "[#{stamp}] #{severity.to_s.upcase}: #{record[:msg]}#{suffix}\n"
        end
      end
    end
  end
end
