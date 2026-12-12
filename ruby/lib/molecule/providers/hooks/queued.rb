# frozen_string_literal: true

require_relative 'provider'

module Molecule
  module Providers
    module Hooks
      FACTORIES = {
        'webhook-capture' => [:webhook, -> { WebhookCapture.new }],
        'webhook-queue' => [:webhook, -> { Queued.new }],
        'webhook-http' => [:webhook, -> { Provider.new }]
      }.freeze

      # Workers exit when the queue drains. Only the final outcome is logged.
      class Queued < Provider
        def initialize(**config)
          super(**config, retryCount: config.fetch(:maxRetries, 5))
          @base = config.fetch(:baseDelay, 1000)
          @cap = config.fetch(:maxDelay, 60_000)
          @limit = config.fetch(:concurrency, 10)
          raise ArgumentError, 'Expected positive concurrency' unless @limit.positive?

          @workers = 0
          @pending = []
          @idle = ConditionVariable.new
        end

        def dispatch(event, payload)
          targets(event).map { |hook| enqueue(Delivery.new(hook, event, payload)) }
        end

        def retry(id) = enqueue(original(id))

        def drain
          @lock.synchronize { @idle.wait(@lock) until @workers.zero? }
        end

        private

        def enqueue(job)
          @lock.synchronize do
            @pending << job
            if @workers < @limit
              @workers += 1
              Thread.new { process }
            end
          end
          job.result(202, 0)
        end

        def next_job
          @lock.synchronize do
            return @pending.shift unless @pending.empty?

            @workers -= 1
            @idle.broadcast if @workers.zero?
            nil
          end
        end

        def process
          while (job = next_job)
            begin
              save(job, deliver_job(job))
            rescue StandardError
              save(job, job.result(0, 0))
            end
          end
        end

        def deliver_job(job)
          result = attempt_job(job)
          job.webhook.retries.times do |index|
            break if result[:success]

            sleep([@base * (2**index), @cap].min.fdiv(1000))
            result = attempt_job(job)
          end
          result
        end

        def attempt_job(job)
          exists = @lock.synchronize { @hooks.key?(job.webhook.id) }
          exists ? send_request(job) : job.result(0, 0)
        end
      end
    end
  end
end
