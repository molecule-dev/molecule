# frozen_string_literal: true

require 'json'
require 'time'
require_relative 'format'

module Molecule
  module Providers
    module Loggers
      # Individual output transport for Winston (console, file, stream, http).
      class WinstonTransport
        def self.build(config, parent_level, parent_silent)
          type = (config[:type] || config['type'] || 'console').to_s
          opts = (config[:options] || config['options'] || {}).transform_keys(&:to_sym)
          explicit_level = config[:level] || config['level']
          level, silent = resolve_transport_level(explicit_level, parent_level, parent_silent)
          sink = resolve_sink(type, opts)
          new(sink:, level:, silent:)
        end

        def self.resolve_transport_level(explicit_level, parent_level, parent_silent)
          return [parent_level, parent_silent] unless explicit_level

          resolved = Winston.resolve_level(explicit_level)
          [resolved[:level], resolved[:silent]]
        end

        def self.resolve_sink(type, opts)
          case type
          when 'file' then FileSink.new(opts.fetch(:filename))
          when 'stream' then validate_stream!(opts[:stream])
          when 'http' then HttpSink.new(opts)
          else $stdout
          end
        end

        def self.validate_stream!(stream)
          return stream if stream.respond_to?(:write)

          raise "winston 'stream' transport requires options.stream (a writable stream with a write() method)."
        end

        def initialize(sink:, level:, silent:)
          @sink = sink
          @level = level
          @silent = silent
        end

        def accepts?(winston_level)
          return false if @silent

          Winston::PRIORITIES.fetch(winston_level) <= Winston::PRIORITIES.fetch(@level)
        end

        def write(line) = @sink.write(line)
      end

      # Append-mode file sink for Winston file transports.
      class FileSink
        def initialize(filename) = @filename = filename
        def write(line) = File.open(@filename, 'a', encoding: 'UTF-8') { |file| file.write(line) }
      end

      # Minimal HTTP sink stub for Winston HTTP transports.
      class HttpSink
        def initialize(opts) = @opts = opts
        def write(_line) = nil
      end

      # Full-featured structured logger matching @molecule/api-logger-winston.
      class Winston
        LEVEL_MAP = { trace: 'silly', debug: 'debug', info: 'info', warn: 'warn', error: 'error' }.freeze
        PRIORITIES = { 'error' => 0, 'warn' => 1, 'info' => 2, 'http' => 3,
                       'verbose' => 4, 'debug' => 5, 'silly' => 6 }.freeze
        ANSI_COLORS = { 'error' => 31, 'warn' => 33, 'info' => 32, 'debug' => 34, 'silly' => 35 }.freeze

        def self.resolve_level(level)
          return { level: 'silly', silent: true } if level.to_s == 'silent'

          { level: level ? LEVEL_MAP.fetch(level.to_sym) : 'silly', silent: false }
        end

        def self.create_logger(**) = new(**)
        def self.default = @default ||= create_logger(format: 'console', level: :trace)

        def initialize(level: nil, format: 'json', transports: nil)
          resolved = self.class.resolve_level(level)
          @level = resolved[:level]
          @silent = resolved[:silent]
          @format = format.to_s
          configs = transports || [{ type: 'console' }]
          @transports = configs.map { |cfg| WinstonTransport.build(cfg, @level, @silent) }
        end

        %i[trace debug info warn error].each do |severity|
          winston_level = LEVEL_MAP.fetch(severity)
          define_method(severity) do |*args|
            emit(winston_level, args)
            nil
          end
        end

        private

        def emit(winston_level, args)
          return if @silent || args.empty?

          entry = build_entry(winston_level, args)
          line = @format == 'console' ? format_console(entry) : "#{JSON.generate(entry)}\n"
          @transports.each { |transport| transport.write(line) if transport.accepts?(winston_level) }
        end

        def build_entry(winston_level, args)
          info = extract_entry_fields(winston_level, args)
          info[:timestamp] = format_timestamp
          Format.serialize_error_keys(info)
        end

        def extract_entry_fields(winston_level, args)
          return single_error_entry(winston_level, args[0]) if args.length == 1 && args[0].is_a?(Exception)
          return message_with_meta(winston_level, args[0], args[1]) if message_meta_pair?(args)

          { level: winston_level, message: Format.format_args(args) }
        end

        def message_meta_pair?(args)
          args.length == 2 && args[0].is_a?(String) && Format.mergeable?(args[1])
        end

        def single_error_entry(winston_level, error)
          { level: winston_level, message: error.message, stack: Format.format_stack(error) }
        end

        def message_with_meta(winston_level, message, meta)
          if meta.is_a?(Exception)
            return { level: winston_level, message: "#{message} #{meta.message}", stack: Format.format_stack(meta) }
          end

          meta.merge(level: winston_level, message:)
        end

        def format_timestamp
          now = Time.now.utc
          @format == 'console' ? now.strftime('%H:%M:%S') : now.iso8601(3)
        end

        def format_console(entry)
          meta = entry.except(:level, :message, :timestamp, :stack)
          meta_str = meta.empty? ? '' : " #{JSON.generate(meta)}"
          stack_str = entry[:stack] ? "\n#{entry[:stack]}" : ''
          code = ANSI_COLORS.fetch(entry[:level], 37)
          "#{entry[:timestamp]} \e[#{code}m#{entry[:level]}\e[39m: #{entry[:message]}#{meta_str}#{stack_str}\n"
        end
      end
    end
  end
end
