# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Volume management mixin for E2B::Provider.
        module ProviderVolumes
          def create_volume(name)
            client_ref = client
            unless Dispatch.supports?(client_ref, :create_volume, :createVolume)
              raise Error, 'E2B client does not expose the volume API'
            end
            return nil if find_volume(name)

            create_volume_idempotent(client_ref, name)
          end

          def remove_volume(name)
            client_ref = client
            unless Dispatch.supports?(client_ref, :destroy_volume, :destroyVolume)
              raise Error, 'E2B client does not expose the volume API'
            end

            volume = find_volume(name)
            return nil unless volume

            vid = Dispatch.read_attr(volume, :volumeId, :volume_id)
            Dispatch.invoke(client_ref, %i[destroy_volume destroyVolume], vid)
            nil
          end

          def volume_exists?(name) = !find_volume(name).nil?
          alias volume_exists volume_exists?

          def list_volumes(options = nil)
            client_ref = client
            unless Dispatch.supports?(client_ref, :list_volumes, :listVolumes)
              raise Error, 'E2B client does not expose the volume API'
            end

            volumes = Dispatch.invoke(client_ref, %i[list_volumes listVolumes])
            attached = attached_volume_names(live_sandboxes)
            filter_volumes(volumes, attached, Dispatch.normalize_hash(options))
          end

          private

          def find_volume(name)
            client_ref = client
            unless Dispatch.supports?(client_ref, :list_volumes, :listVolumes)
              raise Error, 'E2B client does not expose the volume API'
            end

            volumes = Dispatch.invoke(client_ref, %i[list_volumes listVolumes])
            Array(volumes).find { |vol| Dispatch.read_attr(vol, :name) == name }
          end

          def create_volume_idempotent(client_ref, name)
            Dispatch.invoke(client_ref, %i[create_volume createVolume], name)
            nil
          rescue StandardError
            return nil if safe_find_volume(name)

            raise
          end

          def safe_find_volume(name)
            find_volume(name)
          rescue StandardError
            nil
          end

          def attached_volume_names(sandboxes)
            names = Set.new
            sandboxes.each do |sbx|
              Array(Dispatch.read_attr(sbx, :volumeMounts, :volume_mounts)).each do |mount|
                vol_name = Dispatch.read_attr(mount, :name)
                names.add(vol_name) if vol_name
              end
            end
            names
          end

          def filter_volumes(volumes, attached, norm)
            prefix = Dispatch.pick_opt(norm, :namePrefix, :name_prefix)
            has_attached = norm.key?(:attached) && !norm[:attached].nil?
            Array(volumes).filter_map do |vol|
              vname = Dispatch.read_attr(vol, :name).to_s
              next if prefix && !vname.start_with?(prefix)

              is_attached = attached.include?(vname)
              next if has_attached && is_attached != norm[:attached]

              { name: vname, attached: is_attached, createdAt: nil, sizeBytes: nil }
            end
          end
        end
      end
    end
  end
end
