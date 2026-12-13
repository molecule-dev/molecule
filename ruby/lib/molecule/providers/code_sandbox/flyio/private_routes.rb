# frozen_string_literal: true

require 'uri'
require_relative 'api'
require_relative 'flycast'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Flycast assignment queries, ownership validation, and route release.
        module PrivateRouteRelease
          private

          def list_private_assignments(app, signal = nil)
            listed = if signal
                       request_for_destruction("/apps/#{app}/ip_assignments", {}, signal)
                     else
                       @client.request("/apps/#{app}/ip_assignments")
                     end
            assignments = extract_assignment_list(listed)
            assignments&.map { |assignment| normalize_assignment(assignment) }
          end

          def extract_assignment_list(listed)
            return listed if listed.is_a?(Array)
            return nil unless listed.is_a?(Hash)

            listed[:ips] || listed[:ip_assignments]
          end

          def normalize_assignment(assignment)
            net = assignment[:network]
            return assignment if net.is_a?(String)
            return assignment.merge(network: nil) unless net.is_a?(Hash) && net[:org_slug] == org_slug

            assignment.merge(network: net[:name] || '')
          end

          def private_route_matches_network?(target, ip, network, signal = nil)
            return false unless network

            assignments = list_private_assignments(target, signal)
            Array(assignments).any? { |c| c[:ip] == ip && c[:network] == network }
          end

          def release_private_routes(routes, signal, network)
            released = true
            routes.each do |target, ip|
              released = false unless release_one_private_route(target, ip, signal, network)
            end
            released
          end

          def release_one_private_route(target, ip, signal, network)
            return warn_unvalidated_and_keep?(target, ip, network) unless private_route_matches_network?(
              target, ip, network, signal
            )

            delete_private_ip_assignment(target, ip, signal)
            true
          rescue StandardError => e
            Support.check_aborted!(signal)
            warn_route_release_failed(target, ip, e)
            false
          end

          def warn_unvalidated_and_keep?(target, ip, network)
            Support.log(@logger, :warn, 'Kept a Fly private (Flycast) address with unvalidated network ownership',
                        { target:, ip:, network: })
            false
          end

          def delete_private_ip_assignment(target, ip, signal)
            encoded_ip = URI.encode_www_form_component(ip)
            request_for_destruction("/apps/#{target}/ip_assignments/#{encoded_ip}",
                                    { method: 'DELETE', null_on: [404] }, signal)
            Support.log(@logger, :debug, 'Released a Fly private (Flycast) address', { target:, ip: })
          end

          def warn_route_release_failed(target, ip, error)
            Support.log(@logger, :warn,
                        'Failed to release a Fly private (Flycast) address — it will keep pointing at a 6PN ' \
                        'with no apps in it until it is reconciled with `fly ips list`', { target:, ip:, error: })
            nil
          end
        end

        # Flycast private address allocation and metadata-based reuse across 6PNs.
        module PrivateRoutes
          include PrivateRouteRelease

          PRIVATE_ROUTE_FAILED_DEFAULT =
            'Could not allocate a Flycast private address on Fly app "{{app}}" for network ' \
            '"{{network}}", so a sandbox in that network cannot reach "{{host}}:{{port}}". ' \
            'Check that the API token may allocate IPs on "{{app}}", that the app exists in ' \
            'organization "{{org}}", and that it declares an [http_service] or [services] ' \
            'section — Flycast routes through Fly Proxy and does nothing without one.'

          private

          def ensure_private_routes(app, app_existed, attempt = nil, create_region = nil)
            services = private_services(create_region)
            network = network_for(app)
            return { routes: {}, allocated: {} } unless services && !services.empty? && network

            routes = app_existed ? recorded_private_routes(app) : {}
            allocated = {}
            services.each { |service| allocate_missing_route(service, network, routes, allocated, attempt) }
            { routes:, allocated: }
          end

          def allocate_missing_route(service, network, routes, allocated, attempt)
            return if routes[service[:app]]

            record_address_intent(attempt, { targetApp: service[:app], network:, owned: false, resolved: false })
            ip = allocate_private_address(service, network, attempt)
            entry = { targetApp: service[:app], network:, owned: !ip.nil?, resolved: true }
            entry[:ip] = ip if ip
            record_address_intent(attempt, entry)
            return unless ip

            routes[service[:app]] = allocated[service[:app]] = ip
          end

          def record_address_intent(attempt, entry)
            return unless attempt && journal_adapter

            journal_adapter.record_address(attempt[:attemptId], entry)
          end

          def recorded_private_routes(app)
            key = :"#{@metadata_prefix}.#{Flycast::PRIVATE_ROUTES_METADATA_SUFFIX}"
            machines = @client.request("/apps/#{app}/machines", null_on: [404])
            found = Array(machines).find { |m| m.dig(:config, :metadata, key) }
            found ? Flycast.decode_private_routes(found.dig(:config, :metadata, key)) : {}
          rescue StandardError => e
            Support.log(@logger, :warn,
                        'Could not read the Fly sandbox app’s Machines for recorded private routes — ' \
                        'reallocating, which may leave an unreferenced address on the target apps', { app:, error: e })
            {}
          end

          def allocate_private_address(service, network, attempt = nil)
            assignment = post_private_address(service, network, attempt)
            ip = assignment&.dig(:ip)
            raise_missing_private_ip!(service, network) unless ip && !ip.empty?

            log_allocated_route(service, network)
            ip
          rescue FlyApiError => e
            handle_allocate_conflict_or_error!(service, network, attempt, e)
          rescue StandardError => e
            raise if e.message.include?('returned no address') || e.message.include?('no matching assignment')

            raise_private_route_failed!(service, network, e)
          end

          def log_allocated_route(service, network)
            Support.log(@logger, :info, 'Allocated a Fly private (Flycast) address for a sandbox network',
                        { target: service[:app], network:, host: Flycast.flycast_host(service[:app]),
                          port: service[:port] })
          end

          def post_private_address(service, network, attempt)
            ip_type = cfg(:privateIpAssignmentType, :private_ip_assignment_type) || Flycast::DEFAULT_PRIVATE_IP_TYPE
            req = { method: 'POST', body: { type: ip_type, network: } }
            path = "/apps/#{service[:app]}/ip_assignments"
            attempt ? request_for_attempt(attempt, path, req) : @client.request(path, **req)
          end

          def handle_allocate_conflict_or_error!(service, network, attempt, error)
            raise_private_route_failed!(service, network, error) unless [409, 422].include?(error.status)

            assignments = list_private_assignments(service[:app], attempt&.dig(:signal))
            existing = assignments&.find { |c| c[:network] == network }
            return existing[:ip] if existing&.dig(:ip)

            raise CausedError.new("Fly rejected a private-address allocation for \"#{service[:app]}\" on " \
                                  "\"#{network}\", but no matching assignment could be resolved", cause: error)
          end

          def raise_private_route_failed!(service, network, error)
            params = { app: service[:app], network:, host: Flycast.flycast_host(service[:app]),
                       port: service[:port].to_s, org: org_slug }
            msg = Support.translate('codeSandbox.flyio.error.privateRouteFailed', params,
                                    default: PRIVATE_ROUTE_FAILED_DEFAULT)
            raise CausedError.new(msg, cause: error)
          end

          def raise_missing_private_ip!(service, network)
            raise Support.translate(
              'codeSandbox.flyio.error.privateRouteNoAddress', { app: service[:app], network: },
              default: 'Fly allocated a private address on app "{{app}}" for network "{{network}}" but ' \
                       'returned no address, so it can never be released. Check `fly ips list --app {{app}}` ' \
                       'and remove the orphan.'
            )
          end
        end
      end
    end
  end
end
