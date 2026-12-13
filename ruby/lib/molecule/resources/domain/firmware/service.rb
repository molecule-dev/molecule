# frozen_string_literal: true

require 'json'
require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module Firmware
        UUID_RE = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i
        MUTABLE_FIELDS = %w[release_notes download_url checksum file_size status].freeze

        # Owner-scoped firmware version CRUD and row-locking helpers.
        module Service
          module_function

          def uuid?(value) = value.is_a?(String) && UUID_RE.match?(value)
          alias is_uuid uuid?

          def with_firmware_lock(table, id, owner, &block)
            return yield unless Support.transactions_supported?

            pg = Support.postgres_pool?
            Database.with_transaction do
              lock_table(table, id, owner, pg)
              block.call
            end
          end

          def lock_table(table, id, owner, postgres)
            if postgres
              Database.query("SELECT \"id\" FROM \"#{table}\" WHERE \"id\" = $1 AND \"owner_id\" = $2 FOR UPDATE",
                             [id, owner])
            else
              Database.query("UPDATE \"#{table}\" SET \"updated_at\" = \"updated_at\" WHERE 1 = 0")
            end
          end

          def firmware_record(row) = row.merge('file_size' => Support.js_num(row['file_size']))

          def rollout_record(row)
            devices = row['device_ids']
            devices = parse_device_ids(devices) if devices.is_a?(String)
            row.merge('device_ids' => devices.is_a?(Array) ? devices : [])
          end

          def parse_device_ids(raw)
            JSON.parse(raw)
          rescue JSON::ParserError
            []
          end

          def list_firmware_for_owner(user_id, filters = {})
            f = Support.normalize_hash(filters)
            where = [{ field: 'owner_id', operator: '=', value: user_id }]
            where << { field: 'device_type', operator: '=', value: f['device_type'] } if f['device_type']
            where << { field: 'status', operator: '=', value: f['status'] } if f['status']
            limit = f['limit'] || 50
            page = f['page'] || 1
            rows = Database.find_many(FW_TABLE, where:, orderBy: [{ field: 'created_at', direction: 'desc' }],
                                                limit:, offset: (page - 1) * limit)
            rows.map { |r| firmware_record(r) }
          end

          def get_firmware_for_owner(user_id, id)
            return nil unless uuid?(id)

            row = Database.find_by_id(FW_TABLE, id.downcase)
            row && row['owner_id'] == user_id ? firmware_record(row) : nil
          end

          def create_firmware_for_owner(user_id, raw_input)
            input = Support.normalize_hash(raw_input)
            now = Support.iso_now
            res = Database.create(FW_TABLE, {
                                    owner_id: user_id, version: input['version'], device_type: input['device_type'],
                                    release_notes: input['release_notes'] || '', download_url: input['download_url'],
                                    checksum: input['checksum'], file_size: input['file_size'] || 0, status: 'draft',
                                    released_at: nil, created_at: now, updated_at: now
                                  })
            res[:data] ? firmware_record(res[:data]) : nil
          end

          def update_firmware_for_owner(user_id, id, raw_patch)
            existing = get_firmware_for_owner(user_id, id)
            return nil unless existing

            changes = Support.normalize_hash(raw_patch).slice(*MUTABLE_FIELDS)
            res = Database.update_by_id(FW_TABLE, existing['id'], changes.merge('updated_at' => Support.iso_now))
            res[:data] ? firmware_record(res[:data]) : nil
          end

          def publish_firmware_for_owner(user_id, id)
            existing = get_firmware_for_owner(user_id, id)
            return nil unless existing

            now = Support.iso_now
            res = Database.update_by_id(FW_TABLE, existing['id'],
                                        { status: 'published', released_at: now, updated_at: now })
            res[:data] ? firmware_record(res[:data]) : nil
          end
        end
      end
    end
  end
end
