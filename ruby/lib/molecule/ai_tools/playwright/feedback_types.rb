# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Playwright
        # Constants and lightweight AbortSignal/AbortController types for Playwright feedback checkpoints.
        module FeedbackTypes
          RESULT_STATUSES = %w[passed failed skipped unavailable cancelled].freeze
          TEST_OUTCOME_STATUSES = %w[passed failed skipped].freeze

          # Lightweight JS-compatible cancellation signal for native Playwright feedback runs.
          class AbortSignal
            def initialize
              @mutex = Mutex.new
              @aborted = false
              @listeners = []
            end

            def aborted?
              @mutex.synchronize { @aborted }
            end

            alias aborted aborted?

            def add_event_listener(event, listener = nil, _options = nil, &block)
              return unless event.to_s == 'abort'

              handler = listener || block
              return unless handler

              already = @mutex.synchronize do
                @listeners << handler unless @aborted
                @aborted
              end
              handler.call if already
            end

            def remove_event_listener(event, listener)
              return unless event.to_s == 'abort'

              @mutex.synchronize { @listeners.delete(listener) }
            end

            def trigger!
              callbacks = @mutex.synchronize do
                return if @aborted

                @aborted = true
                @listeners.shift(@listeners.length)
              end
              callbacks.each(&:call)
            end
          end

          # Lightweight JS-compatible AbortController paired with an AbortSignal.
          class AbortController
            attr_reader :signal

            def initialize
              @signal = AbortSignal.new
            end

            def abort
              @signal.trigger!
            end
          end
        end
      end
    end
  end
end
