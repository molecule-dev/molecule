# frozen_string_literal: true

require 'uri'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Flycast cross-6PN private service parsing, egress port unioning, and URL validation.
        module Flycast
          FLYCAST_SUFFIX = '.flycast'
          PRIVATE_ROUTES_METADATA_SUFFIX = 'privateRoutes'
          DEFAULT_PRIVATE_IP_TYPE = 'private_v6'
          APP_NAME = /\A[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\z/
          EXPLICIT_PORT_RE = %r{\A[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/@]*@)?(?:\[[^\]]+\]|[^/:?#]+):(\d+)}

          # Validates `.flycast` URLs inside sandbox environment variables against declared services.
          module RouteValidator
            module_function

            def assert_for_env(env, services)
              return unless env

              declared = Array(services)
              env.each do |key, value|
                next unless value.is_a?(String) && value.downcase.include?(FLYCAST_SUFFIX)

                target = flycast_target(value)
                validate_target!(key.to_s, target, declared) if target
              end
            end

            def flycast_target(value)
              uri = URI.parse(value)
              host = uri.host&.downcase
              return nil unless host&.end_with?(FLYCAST_SUFFIX)

              app = host[0...-FLYCAST_SUFFIX.length]
              return nil if app.empty?

              port = explicit_url_port(value, uri)
              port ? { app:, port: } : { app: }
            rescue URI::InvalidURIError
              nil
            end

            def explicit_url_port(value, uri)
              match = EXPLICIT_PORT_RE.match(value)
              return nil unless match

              port = match[1].to_i
              return nil if uri.respond_to?(:default_port) && uri.default_port == port

              port
            end

            def validate_target!(key, target, declared)
              for_app = declared.select { |service| service[:app] == target[:app] }
              raise_undeclared_route!(key, target[:app]) if for_app.empty?
              return unless target[:port] && for_app.none? { |service| service[:port] == target[:port] }

              raise_port_mismatch!(key, target, for_app)
            end

            def raise_undeclared_route!(key, app)
              raise Support.translate(
                'codeSandbox.flyio.error.undeclaredPrivateRoute',
                { key:, app:, host: Flycast.flycast_host(app) },
                default: '{{key}} points at "{{host}}", but "{{app}}" is not a declared Fly private service, ' \
                         'so no Flycast address is allocated into this project\'s 6PN and the name will not ' \
                         'resolve inside the sandbox. Add "{{app}}:<port>" to FLY_SANDBOX_PRIVATE_SERVICES ' \
                         '(or config.privateServices).'
              )
            end

            def raise_port_mismatch!(key, target, for_app)
              declared_ports = for_app.map { |s| s[:port] }.join(', ')
              raise Support.translate(
                'codeSandbox.flyio.error.privateRoutePortMismatch',
                { key:, app: target[:app], port: target[:port].to_s, host: Flycast.flycast_host(target[:app]),
                  declaredPorts: declared_ports },
                default: '{{key}} dials "{{host}}" on port {{port}}, but the declared Fly private service ' \
                         'for "{{app}}" is on port {{declaredPorts}}. The sandbox egress policy allows the ' \
                         'declared port, so the connection would be dropped. Make the two match.'
              )
            end
          end

          module_function

          def flycast_host(app) = "#{app}#{FLYCAST_SUFFIX}"

          def parse_private_services(raw)
            entries = raw.to_s.split(',').map(&:strip).reject(&:empty?)
            return nil if entries.empty?

            entries.map { |entry| parse_private_service_entry(entry) }.uniq
          end

          def parse_private_service_entry(entry)
            index = entry.rindex(':')
            app = index&.positive? ? entry[0...index] : ''
            port = index ? Support.parse_strict_port(entry[(index + 1)..]) : nil
            return { app:, port: } if APP_NAME.match?(app) && app.length <= 63 && port

            raise_bad_private_service!(entry)
          end

          def raise_bad_private_service!(entry)
            raise Support.translate(
              'codeSandbox.flyio.error.badPrivateService',
              { entry: },
              default: 'Invalid Fly private service "{{entry}}" — expected "<fly-app>:<port>", ' \
                       'e.g. "molecule-pg-tenant:5432". The app is the Fly app a Flycast address is ' \
                       'allocated on; the port is the one a sandbox dials it at.'
            )
          end

          def merge_egress_ports(ports, services)
            return nil unless ports
            return ports if services.nil? || services.empty?

            additions = services.map { |s| { protocol: 'tcp', port: s[:port] } }
            (ports + additions).uniq { |p| [p[:protocol], p[:port]] }
          end

          def encode_private_routes(routes)
            routes.map { |app, ip| "#{app}=#{ip}" }.join(',')
          end

          def decode_private_routes(raw)
            raw.to_s.split(',').each_with_object({}) do |entry, routes|
              index = entry.index('=')
              next unless index&.positive?

              app = entry[0...index].strip
              ip = entry[(index + 1)..].strip
              routes[app] = ip unless app.empty? || ip.empty?
            end
          end

          def assert_private_routes_for_env(env, services)
            RouteValidator.assert_for_env(env, services)
          end
        end
      end
    end
  end
end
