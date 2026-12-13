# frozen_string_literal: true

require 'securerandom'
require_relative '../logger'

module Molecule
  module Providers
    # Named loggers share a threshold within each name.
    class LogLevel
      @levels = {}
      @mutex = Mutex.new

      def self.change(name, level)
        raise ArgumentError unless Logger::LEVELS.include?(level.to_sym)

        @mutex.synchronize { @levels[name] = level.to_sym }
      end

      def self.threshold(name) = @mutex.synchronize { @levels.fetch(name, :trace) }

      def initialize(name: 'molecule', level: :trace, target: Logger::Console)
        @name = name
        @target = target
        self.level = level
      end

      def level = self.class.threshold(@name)

      def level=(value)
        self.class.change(@name, value)
      end

      Logger::LEVELS.take(5).each_with_index do |severity, index|
        define_method(severity) do |*args|
          @target.public_send(severity, *args) if index >= Logger::LEVELS.index(level)
        end
      end
    end

    # The activity body may contain sensitive fields. Log only the event identifiers.
    class ConsoleActivity
      def record(event)
        message = "[activity] #{event[:type]} #{event[:status]}"
        Logger.info(message, event.slice(:id, :type, :status, :timestamp))
      rescue StandardError
        fallback(message)
      end

      private

      def fallback(message)
        Logger::Console.warn('Activity logger failed.')
        Logger::Console.info(message)
      rescue StandardError
        nil
      end
    end

    # Isolate request context between Rails fibers.
    class ConsoleErrors
      LEVELS = { 'fatal' => :error, 'error' => :error, 'warning' => :warn, 'info' => :info, 'debug' => :debug }.freeze

      def scope_user(user)
        Thread.current[:molecule_error_user] = user
      end

      alias set_user scope_user

      def capture_exception(error, context = nil)
        report(:error, 'exception', { error: }, context || {})
      end

      def capture_message(message, level = nil, context = nil)
        level ||= 'info'
        report(LEVELS.fetch(level.to_s), 'message', { message:, level: }, context || {})
      end

      def flushed?(_timeout = nil) = true
      alias flush flushed?

      private

      def report(method, kind, event, context)
        id = SecureRandom.uuid
        fields = context.slice(:tags, :extra, :request).compact
        user = context[:user] || Thread.current[:molecule_error_user]
        fields[:user] = user if user
        Bond.logger.public_send(method, "error-tracking: #{kind} captured", fields.merge(event, eventId: id))
        id
      end
    end
  end
end
