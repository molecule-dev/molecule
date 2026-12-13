# frozen_string_literal: true

require_relative 'api'
require_relative 'egress'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Egress network-policy application, readback, and shared IPv4 allocation for Fly apps.
        module AppNetworking
          def reconcile_egress_policy(app, recorded_region = nil)
            target_region = region(recorded_region)
            ports = egress_allowed_ports(target_region)
            return nil unless ports

            apply_egress_policy(app, nil, target_region)
            ports
          end

          private

          def apply_egress_policy(app, attempt = nil, create_region = nil)
            ports = egress_allowed_ports(create_region)
            return unless ports

            name = cfg(:egressPolicyName, :egress_policy_name) || Egress::DEFAULT_EGRESS_POLICY_NAME
            policy = build_egress_policy(app, name, ports)
            post_egress_policy(app, attempt, policy)
            Support.log(@logger, :info, 'Applied Fly egress network policy',
                        { app:, name:, ports:, updated: !policy[:id].nil?,
                          publicReach: Egress.describe_public_reach(ports) })
          end

          def build_egress_policy(app, name, ports)
            id = lookup_existing_policy_id(app, name)
            policy = { name:, selector: { all: true }, rules: [{ action: 'allow', direction: 'egress', ports: }] }
            policy[:id] = id if id
            policy
          end

          def lookup_existing_policy_id(app, name)
            listed = @client.request("/apps/#{app}/network_policies", null_on: [404])
            Egress.extract_policy_id(listed, name)
          rescue StandardError => e
            Support.log(@logger, :warn, 'Could not list Fly network policies — applying the egress policy as a create',
                        { app:, error: e })
            nil
          end

          def post_egress_policy(app, attempt, policy)
            req = { method: 'POST', body: policy }
            if attempt
              request_for_attempt(attempt, "/apps/#{app}/network_policies",
                                  req)
            else
              @client.request("/apps/#{app}/network_policies", **req)
            end
          end

          def read_applied_policy_ports(app)
            name = cfg(:egressPolicyName, :egress_policy_name) || Egress::DEFAULT_EGRESS_POLICY_NAME
            listed = @client.request("/apps/#{app}/network_policies", null_on: [404])
            Egress.extract_policy_ports(listed, name)
          rescue StandardError => e
            Support.log(@logger, :warn, 'Could not read the Fly egress policy back — reporting on the probe alone',
                        { app:, error: e })
            nil
          end

          def assign_shared_ipv4(app, attempt = nil)
            req = { method: 'POST', body: { type: cfg(:ipAssignmentType, :ip_assignment_type) || 'shared_v4' } }
            if attempt
              request_for_attempt(attempt, "/apps/#{app}/ip_assignments",
                                  req)
            else
              @client.request("/apps/#{app}/ip_assignments", **req)
            end
          rescue StandardError => e
            handle_ipv4_assignment_error!(app, attempt, e)
          end

          def handle_ipv4_assignment_error!(app, attempt, error)
            Support.check_aborted!(attempt[:signal]) if attempt
            journal_adapter&.assert_generation(attempt[:attemptId], attempt[:generation]) if attempt
            Support.log(@logger, :warn,
                        'Failed to assign a shared IPv4 to the Fly sandbox app — the public preview URL will ' \
                        'not resolve until an address is allocated', { app:, error: })
          end
        end

        # Fly app provisioning mixed into Provider.
        module AppProvisioning
          include AppNetworking

          private

          def ensure_app(app, options = {})
            existing = @client.request("/apps/#{app}", null_on: [404])
            return { routes: {}, allocated: {}, created: false } if existing && options[:require_created]

            created_here = existing ? false : create_fly_app?(app, options)
            return { routes: {}, allocated: {}, created: false } if options[:require_created] && !created_here

            finalize_app_setup(app, existing, created_here, options)
          end

          def create_fly_app?(app, options)
            body = app_create_body(app)
            record_app_provenance(options[:attempt], 'pending')
            dispatch_app_create(app, body, options)
            true
          rescue FlyApiError => e
            raise unless [409, 422].include?(e.status)

            record_app_provenance(options[:attempt], 'adopted')
            Support.log(@logger, :debug, 'Fly sandbox app already exists', { app: })
            false
          end

          def app_create_body(app)
            body = { name: app, org_slug: org_slug }
            net = network_for(app)
            body[:network] = net if net
            body
          end

          def dispatch_app_create(app, body, options)
            attempt = options[:attempt]
            if attempt
              request_for_attempt(attempt, '/apps',
                                  { method: 'POST', body: })
            else
              @client.request('/apps', method: 'POST', body:)
            end
            options[:ownership][:created] = true if options[:ownership]
            record_app_provenance(attempt, 'created')
            Support.log(@logger, :info, 'Created Fly sandbox app', { app:, network: body[:network] })
          end

          def record_app_provenance(attempt, outcome)
            return unless attempt && journal_adapter

            journal_adapter.record_app_provenance(attempt[:attemptId], attempt[:generation], outcome)
          end

          def finalize_app_setup(app, existing, created_here, options)
            assign_shared_ipv4(app, options[:attempt]) if created_here && cfg(:assignSharedIpv4, :assign_shared_ipv4)
            apply_egress_policy(app, options[:attempt], options[:create_region])
            return { routes: {}, allocated: {}, created: created_here } if options[:private_routes] == false

            routes = ensure_private_routes(app, !existing.nil?, options[:attempt], options[:create_region])
            routes.merge(created: created_here)
          end
        end
      end
    end
  end
end
