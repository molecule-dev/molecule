# frozen_string_literal: true

require_relative '../router'
require_relative 'rollout_service'
require_relative 'validation'

module Molecule
  module Resources
    module Domain
      module Firmware
        # Express-style HTTP routes for firmware versions and OTA rollouts.
        module Mount
          module_function

          def mount_firmware_routes(router, require_device_token:, prefix: '')
            mount_version_routes(router, prefix)
            mount_rollout_routes(router, require_device_token, prefix)
            router
          end

          def mount_version_routes(router, prefix)
            base = prefix.empty? ? '/' : prefix
            id_path = "#{prefix}/:id"
            router.get(base, query_schema(:parse_list_firmware_query), VersionHandlers.method(:handle_list))
            router.get(id_path, VersionHandlers.method(:handle_read))
            router.post(base, body_schema(:parse_create_firmware), VersionHandlers.method(:handle_create))
            router.put(id_path, body_schema(:parse_update_firmware), VersionHandlers.method(:handle_update))
            router.post("#{id_path}/publish", VersionHandlers.method(:handle_publish))
          end

          def mount_rollout_routes(router, require_device_token, prefix)
            router.get("#{prefix}/rollouts/list", query_schema(:parse_list_rollouts_query),
                       RolloutHandlers.method(:handle_list_rollouts))
            router.post("#{prefix}/rollouts", body_schema(:parse_create_rollout),
                        RolloutHandlers.method(:handle_create_rollout))
            router.post("#{prefix}/rollouts/:rolloutId/devices/:deviceId/status",
                        no_store_mw, RateLimiter.middleware('firmware:device-status'),
                        require_device_token,
                        body_schema(:parse_device_status), RolloutHandlers.method(:handle_device_status))
          end

          def body_schema(name) = Validator.validate_body(&Validation.method(name))
          def query_schema(name) = Validator.validate_query(&Validation.method(name))

          def no_store_mw
            lambda do |_req, res, nxt|
              res.set_header('Cache-Control', 'no-store')
              nxt.call
            end
          end
        end

        # Firmware version CRUD and publishing handlers.
        module VersionHandlers
          module_function

          def handle_list(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            res.json(Service.list_firmware_for_owner(uid, req.query))
          rescue StandardError
            internal_error(res)
          end

          def handle_read(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            row = Service.get_firmware_for_owner(uid, req.param('id'))
            row ? res.json(row) : not_found(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_create(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            created = Service.create_firmware_for_owner(uid, req.body)
            created ? res.status(201).json(created) : internal_error(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_update(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            updated = Service.update_firmware_for_owner(uid, req.param('id'), req.body)
            updated ? res.json(updated) : not_found(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_publish(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            published = Service.publish_firmware_for_owner(uid, req.param('id'))
            published ? res.json(published) : not_found(res)
          rescue StandardError
            internal_error(res)
          end

          def unauthorized(res)
            res.status(401).json({ 'error' => I18n.t('auth.unauthorized', default: 'Unauthorized') })
          end

          def not_found(res)
            res.status(404).json({ 'error' => I18n.t('firmware.notFound', default: 'Firmware version not found.') })
          end

          def internal_error(res)
            res.status(500).json({ 'error' => I18n.t('errors.internalServer', default: 'Internal server error') })
          end
        end

        # Firmware rollout creation, listing and device status updates.
        module RolloutHandlers
          module_function

          def handle_list_rollouts(req, res)
            uid = Support.session_user_id(res)
            return VersionHandlers.unauthorized(res) unless uid

            res.json(RolloutService.list_rollouts_for_owner(uid, req.query))
          rescue StandardError
            VersionHandlers.internal_error(res)
          end

          def handle_create_rollout(req, res)
            uid = Support.session_user_id(res)
            return VersionHandlers.unauthorized(res) unless uid

            result = RolloutService.create_rollout_for_owner(uid, req.body)
            return respond_rollout_error(res, result['reason']) unless result['ok']

            res.status(201).json(result['rollout'])
          rescue StandardError
            VersionHandlers.internal_error(res)
          end

          def handle_device_status(req, res)
            auth = extract_device_auth(res)
            return invalid_token(res) unless auth

            device_id = req.param('deviceId').to_s
            return mismatched_token(res) unless device_id == auth['deviceId']

            apply_status_response(req, res, auth, device_id)
          rescue StandardError
            VersionHandlers.internal_error(res)
          end

          def invalid_token(res)
            res.status(401).json({ 'error' => I18n.t('devices.invalidToken', default: 'Invalid device token.') })
          end

          def mismatched_token(res)
            res.status(403).json({ 'error' => I18n.t('devices.tokenMismatch',
                                                     default: 'Token does not match device.') })
          end

          def extract_device_auth(res)
            raw = res.locals[:deviceAuth]
            raw.is_a?(Hash) ? raw.transform_keys(&:to_s) : nil
          end

          def apply_status_response(req, res, auth, device_id)
            result = RolloutService.record_rollout_device_status(
              { 'rolloutId' => req.param('rolloutId').to_s, 'deviceId' => device_id, 'ownerId' => auth['ownerId'],
                'status' => req.body['status'], 'errorMessage' => req.body['error_message'] }
            )
            return res.json({ 'ok' => true }) if result['ok']

            res.status(404).json({ 'error' => I18n.t('firmware.taskNotFound',
                                                     default: 'Firmware update task not found.') })
          end

          def respond_rollout_error(res, reason)
            return VersionHandlers.not_found(res) if reason == 'not_found'
            if reason == 'not_published'
              return res.status(400).json({ 'error' => I18n.t('firmware.notPublished',
                                                              default: 'Firmware must be published before rollout.') })
            end

            fallback = 'At least one owned device id or a fleet with members is required.'
            res.status(400).json({ 'error' => I18n.t('firmware.rolloutTargetsRequired', default: fallback) })
          end
        end
      end
    end
  end
end
