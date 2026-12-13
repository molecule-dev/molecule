# frozen_string_literal: true

require 'time'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Snapshot/template durability mixin for E2B::Provider.
        module ProviderTemplates
          def commit_template(options)
            client_ref = require_snapshot_method(:create_snapshot, :createSnapshot)
            norm = Dispatch.normalize_hash(options)
            sandbox_id = Dispatch.pick_opt(norm, :sandboxId, :sandbox_id)
            template_id = Dispatch.pick_opt(norm, :templateId, :template_id)
            snapshot = capture_snapshot(client_ref, sandbox_id, template_id, norm)
            build_committed_template(template_id, snapshot, norm[:label])
          end

          def get_template(template_id)
            client_ref = require_snapshot_method(:list_snapshots, :listSnapshots)
            found = Dispatch.invoke(client_ref, %i[list_snapshots listSnapshots], { name: template_id, limit: 1 })
            snapshot = Array(found).first
            return nil unless snapshot

            in_use = live_sandboxes.any? { |sbx| Dispatch.read_attr(sbx, :name) == template_id }
            build_template_record(template_id, snapshot, in_use)
          end

          def list_templates(options = nil)
            client_ref = require_snapshot_method(:list_snapshots, :listSnapshots)
            prefix = Dispatch.pick_opt(Dispatch.normalize_hash(options), :idPrefix, :id_prefix)
            snapshots = Dispatch.invoke(client_ref, %i[list_snapshots listSnapshots])
            project_templates(snapshots, prefix, live_template_names(live_sandboxes))
          end

          def remove_template(template_id)
            client_ref = require_snapshot_method(:delete_snapshot, :deleteSnapshot)
            template = get_template(template_id)
            return nil unless template

            assert_template_unused!(template, template_id)
            Dispatch.invoke(client_ref, %i[delete_snapshot deleteSnapshot], template[:ref])
            nil
          end

          private

          def require_snapshot_method(*names)
            client_ref = client
            raise Error, 'E2B client does not expose the snapshot API' unless Dispatch.supports?(client_ref, *names)

            client_ref
          end

          def assert_template_unused!(template, template_id)
            return unless template[:inUse]

            raise Error, "Refusing to delete template \"#{template_id}\": a sandbox is currently running from it"
          end

          def capture_snapshot(client_ref, sandbox_id, template_id, norm)
            paths = Array(Dispatch.pick_opt(norm, :capturePaths, :capture_paths))
            @snapshot_gate.with_snapshot_gate(sandbox_id) do
              if !paths.empty? && Dispatch.supports?(client_ref, :get_info, :getInfo)
                assert_capture_paths_unmounted!(client_ref, sandbox_id, paths)
              end
              Dispatch.invoke(client_ref, %i[create_snapshot createSnapshot], sandbox_id, template_id)
            end
          end

          def assert_capture_paths_unmounted!(client_ref, sandbox_id, paths)
            info = Dispatch.invoke(client_ref, %i[get_info getInfo], sandbox_id)
            Array(Dispatch.read_attr(info, :volumeMounts, :volume_mounts)).each do |mount|
              mpath = Dispatch.read_attr(mount, :path).to_s
              shadowed = paths.find { |path| path == mpath || path.start_with?("#{mpath}/") }
              next unless shadowed

              mname = Dispatch.read_attr(mount, :name)
              raise Error,
                    "Cannot capture \"#{shadowed}\" into an E2B snapshot: it is on the mounted volume " \
                    "\"#{mname}\", which the snapshot does not image"
            end
          end

          def build_committed_template(template_id, snapshot, label)
            rec = {
              id: template_id, ref: Dispatch.read_attr(snapshot, :snapshotId, :snapshot_id),
              createdAt: Time.now.utc.iso8601(3), sizeBytes: nil, inUse: true
            }
            rec[:label] = label unless label.nil?
            rec
          end

          def build_template_record(template_id, snapshot, in_use)
            {
              id: template_id, ref: Dispatch.read_attr(snapshot, :snapshotId, :snapshot_id),
              createdAt: '', sizeBytes: nil, inUse: in_use
            }
          end

          def live_template_names(sandboxes)
            sandboxes.each_with_object(Set.new) do |sbx, names|
              name = Dispatch.read_attr(sbx, :name)
              names.add(name) if name && !name.empty?
            end
          end

          def project_templates(snapshots, prefix, in_use_names)
            Array(snapshots).filter_map do |snapshot|
              id = Dispatch.bare_snapshot_name(snapshot)
              next if prefix && !id.start_with?(prefix)

              build_template_record(id, snapshot, in_use_names.include?(id))
            end
          end
        end
      end
    end
  end
end
