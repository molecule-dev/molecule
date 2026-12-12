# frozen_string_literal: true

require_relative 'media'

module Molecule
  module Providers
    module Hosted
      # Ad hoc uptime probes and scheduled project monitors use the same validated spec.
      class Monitor < Media
        ALTERNATIVE = 'provider (e.g. @molecule/api-uptime-fetch)'
        SCOPE = 'uptime'
        LIMIT = 'The URL is limited to 2,048 characters and the probe budget (timeoutMs) to 30,000.'

        def initialize(**config)
          super(timeoutMs: 45_000, **config)
        end

        def probe(input)
          result = request('uptime/probe', **spec(input))
          return result if result[:status].is_a?(String) && result[:checkedAt].is_a?(String)

          missing('probe verdict')
        end

        def schedule_monitor(input)
          interval = input[:intervalSeconds]
          unless interval.is_a?(Integer) && interval.between?(60, 86_400)
            invalid('"intervalSeconds" must be a whole number between 60 and 86400.')
          end

          body = spec(input).merge(input.slice(:intervalSeconds, :id, :alertPush, :paused))
          monitor = request('uptime/schedule', **body)[:monitor]
          return monitor if monitor.is_a?(Hash) && !monitor[:id].to_s.empty?

          missing('monitor')
        end

        def list_monitors = request('uptime/monitors')[:monitors] || []

        def monitor_history(id, limit = 100)
          invalid('"monitorId" is required.') if id.to_s.empty?
          unless limit.is_a?(Integer) && limit.between?(1, 500)
            invalid('"limit" must be a whole number between 1 and 500.')
          end

          request('uptime/history', monitorId: id, limit:)
        end

        def remove_monitor(id)
          invalid('"id" is required.') if id.to_s.empty?
          request('uptime/remove', id:)
        end

        private

        def spec(input)
          require_relative '../../uptime'
          checked = Molecule::Uptime.validate(input)
          invalid(checked[:message]) unless checked[:ok]
          checked[:spec]
        end

        def missing(field)
          raise ServiceError.new("molecule.dev returned no #{field}.", 502, 'hostedServices.error.upstreamFailed')
        end

        def hint(status)
          return 'No such monitor for this project — list your monitors and use their ids.' if status == 404

          super
        end
      end
    end
  end
end
