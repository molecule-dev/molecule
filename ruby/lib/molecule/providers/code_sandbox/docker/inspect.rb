# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Volume inspection and live container resource update helpers.
        module InspectResources
          DISK_UNSUPPORTED_ERR = 'The Docker sandbox provider cannot cap a container or volume size portably ' \
                                 '(it needs a specific storage driver, e.g. overlay2 on xfs with pquota, and ' \
                                 'errors on the common overlay2/ext4 host), so `diskMB` cannot be applied. ' \
                                 'Cap disk at the host or volume level instead.'
          VOLUME_ATTACH_WARN = 'Could not determine volume attachment — reporting every volume as attached ' \
                               'so nothing is reclaimed on a guess'

          module_function

          def list_docker_volumes(ctx, options = nil)
            listed = Support.invoke_request(Support.fetch_key(ctx, :request), '/volumes')
            unattached = fetch_unattached_volumes(ctx)
            Array(Support.fetch_key(listed, :Volumes)).filter_map { |vol| project_volume(vol, unattached, options) }
          end

          def fetch_unattached_volumes(ctx)
            filter = Support.encode_component(JSON.generate({ dangling: ['true'] }))
            dangling = Support.invoke_request(Support.fetch_key(ctx, :request), "/volumes?filters=#{filter}")
            Set.new(Array(Support.fetch_key(dangling, :Volumes)).map { |v| Support.fetch_key(v, :Name) })
          rescue StandardError => e
            Support.log_event(ctx, :warn, VOLUME_ATTACH_WARN, { error: e })
            nil
          end

          def project_volume(vol, unattached, options)
            name = Support.fetch_key(vol, :Name)
            attached = unattached.nil? || !unattached.include?(name)
            return nil unless volume_matches?(name, attached, options)

            size = Support.dig_field(vol, :UsageData, :Size)
            { name:, attached:, createdAt: Support.fetch_key(vol, :CreatedAt),
              sizeBytes: size.is_a?(Numeric) && size >= 0 ? size : nil }
          end

          def volume_matches?(name, attached, options)
            prefix = Support.opt(options, :namePrefix, :name_prefix)
            return false if prefix && !name.start_with?(prefix)

            wanted = Support.fetch_key(options, :attached)
            wanted.nil? || wanted == attached
          end

          def update_container_resources(ctx, container_id, resources)
            raise DISK_UNSUPPORTED_ERR unless Support.opt(resources, :diskMB, :disk_mb).nil?

            payload = build_resource_update(resources)
            return nil if payload.empty?

            Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{container_id}/update",
                                   'POST', payload)
            nil
          end

          def build_resource_update(resources)
            update = {}
            cpu = Support.fetch_key(resources, :cpu)
            update[:NanoCPUs] = (cpu * 1_000_000_000).round unless cpu.nil?
            apply_memory_update(update, Support.opt(resources, :memoryMB, :memory_mb))
            pids = Support.opt(resources, :pidsLimit, :pids_limit)
            update[:PidsLimit] = pids unless pids.nil?
            update
          end

          def apply_memory_update(update, memory_mb)
            return if memory_mb.nil?

            bytes = (memory_mb * 1024 * 1024).round
            update[:Memory] = bytes
            update[:MemorySwap] = bytes * 2
          end
        end

        # Container descriptors and label-based container queries.
        module Inspect
          NEVER_STARTED = '0001-01-01T00:00:00Z'
          LEGACY_404_RE = /\ADocker API(?: GET [^\s:]+)?: 404\b/

          module_function

          def to_descriptor(ctx, info)
            prefix = Support.opt(ctx, :labelPrefix, :label_prefix)
            labels = extract_labels(info)
            { id: Support.fetch_key(info, :Id), projectId: labels["#{prefix}.projectId"],
              status: Support.dig_field(info, :State, :Running) ? 'running' : 'stopped',
              labels:, createdAt: Support.fetch_key(info, :Created),
              startedAt: normalize_started_at(Support.dig_field(info, :State, :StartedAt)),
              templateRef: Support.dig_field(info, :Config, :Image) || Support.fetch_key(info, :Image),
              volumeName: labels["#{prefix}.volumeName"] || volume_from_mount(info),
              ports: extract_ports(ctx, info) }
          end

          def extract_labels(info)
            raw = Support.dig_field(info, :Config, :Labels)
            raw.is_a?(Hash) ? raw.transform_keys(&:to_s) : {}
          end

          def normalize_started_at(started_at)
            !started_at || started_at.empty? || started_at == NEVER_STARTED ? nil : started_at
          end

          def volume_from_mount(info)
            mounts = Support.fetch_key(info, :Mounts)
            found = mounts.is_a?(Array) ? mounts.find { |m| Support.fetch_key(m, :Type) == 'volume' } : nil
            found ? Support.fetch_key(found, :Name) : nil
          end

          def extract_ports(ctx, info)
            port_map = Support.dig_field(info, :NetworkSettings, :Ports)
            return [] unless port_map.is_a?(Hash)

            advertised = Support.opt(ctx, :advertisedHost, :advertised_host)
            port_map.each_with_object([]) do |(spec, bindings), out|
              sandbox_port = parse_int(spec.to_s.split('/').first)
              append_port_bindings(out, sandbox_port, bindings, advertised) if sandbox_port
            end
          end

          def append_port_bindings(out, sandbox_port, bindings, advertised)
            Array(bindings).each do |binding|
              mapped = map_port_binding(sandbox_port, binding, advertised)
              out << mapped if mapped
            end
          end

          def map_port_binding(sandbox_port, binding, advertised)
            port = parse_int(Support.fetch_key(binding, :HostPort))
            return nil unless port&.positive?

            host_ip = Support.fetch_key(binding, :HostIp)
            host = wildcard_ip?(host_ip) ? (advertised || '127.0.0.1') : host_ip
            { sandboxPort: sandbox_port, host:, port: }
          end

          def wildcard_ip?(host_ip) = host_ip.nil? || host_ip.empty? || %w[0.0.0.0 ::].include?(host_ip)

          def parse_int(raw)
            match = /\A\s*([+-]?\d+)/.match(raw.to_s)
            match ? match[1].to_i : nil
          end

          def describe_container(ctx, id)
            info = Support.invoke_request(Support.fetch_key(ctx, :request), "/containers/#{id}/json")
            to_descriptor(ctx, info)
          rescue StandardError => e
            return nil if not_found_error?(e)

            raise
          end

          def not_found_error?(error)
            status = error.respond_to?(:status) ? error.status : nil
            status == 404 || (status.nil? && LEGACY_404_RE.match?(error.message.to_s))
          end

          def find_containers(ctx, query = nil)
            listed = Support.invoke_request(Support.fetch_key(ctx, :request), find_path(ctx, query))
            statuses = Support.fetch_key(query, :statuses)
            Array(listed).filter_map { |entry| describe_if_matching(ctx, entry, statuses) }
          end

          def find_path(ctx, query)
            filters = label_filters_for(ctx, query)
            return '/containers/json?all=true' if filters.empty?

            "/containers/json?all=true&filters=#{Support.encode_component(JSON.generate({ label: filters }))}"
          end

          def label_filters_for(ctx, query)
            labels = Support.fetch_key(query, :labels)
            filters = labels.is_a?(Hash) ? labels.map { |k, v| "#{k}=#{v}" } : []
            project_id = Support.opt(query, :projectId, :project_id)
            prefix = Support.opt(ctx, :labelPrefix, :label_prefix)
            filters << "#{prefix}.projectId=#{project_id}" if project_id && !project_id.empty?
            filters
          end

          def describe_if_matching(ctx, entry, statuses)
            id = Support.fetch_key(entry, :Id)
            descriptor = describe_container(ctx, id)
            unless descriptor
              Support.log_event(ctx, :debug, 'Sandbox vanished between listing and inspection', { id: })
              return nil
            end
            statuses && !statuses.include?(descriptor[:status]) ? nil : descriptor
          end

          def list_docker_volumes(ctx, options = nil) = InspectResources.list_docker_volumes(ctx, options)

          def update_container_resources(ctx, container_id, resources)
            InspectResources.update_container_resources(ctx, container_id, resources)
          end
        end
      end
    end
  end
end
