# frozen_string_literal: true

require_relative 'ai_models'
require_relative 'ai_conversation'
require_relative 'api_key'
require_relative 'notification'
require_relative 'activity_feed'
require_relative 'trash_handlers'
require_relative 'version_history_handlers'
require_relative 'share_handlers'

if defined?(Molecule::ResourceController)
  module Molecule
    module Resources
      module Platform
        # Base Rails controller bridging ActionController::API to portable Platform handlers.
        class BasePlatformController < Molecule::ResourceController
          PARAM_MAP = {
            'project_id' => 'projectId', 'resource_type' => 'resourceType',
            'resource_id' => 'resourceId', 'trash_id' => 'trashId',
            'version_id' => 'versionId', 'from_version_id' => 'fromVersionId',
            'to_version_id' => 'toVersionId'
          }.freeze

          private

          def public_read? = true

          def dispatch_handler(handler)
            res = Response.new(locals: build_locals)
            handler.call(build_request, res)
            write_response(res)
          end

          def build_request
            Request.new(params: normalized_params, query: request.query_parameters,
                        body: parsed_body, headers: request_headers,
                        method: request.request_method, path: request.path)
          end

          def normalized_params
            raw = request.path_parameters.transform_keys(&:to_s)
            mapped = raw.dup
            PARAM_MAP.each { |snake, camel| mapped[camel] = raw[snake] if raw.key?(snake) }
            mapped
          end

          def parsed_body
            request.request_parameters
          rescue StandardError
            {}
          end

          def request_headers
            { 'authorization' => request.authorization.to_s,
              'x-api-key' => request.headers['X-API-Key'].to_s }
          end

          def build_locals
            return {} unless @user

            claims = (@session_claims || {}).transform_keys(&:to_s)
            { session: claims.merge('userId' => @user.id) }
          end

          def write_response(res)
            res.headers.each { |name, value| response.set_header(name, value) }
            status = res.status_code
            return render(plain: res.chunks.join, status:) unless res.chunks.empty?
            return head(status) if status == 204 || res.body.nil?

            render json: res.body, status:
          end
        end

        # Rails controller for @molecule/api-resource-ai-models.
        class AiModelsController < BasePlatformController
          def list = dispatch_handler(AiModels.method(:list))
        end

        # Rails controller for @molecule/api-resource-ai-conversation.
        class AiConversationsController < BasePlatformController
          def chat = dispatch_handler(AiConversation.method(:chat))
          def history = dispatch_handler(AiConversation.method(:history))
          def read = dispatch_handler(AiConversation.method(:read))
          def update = dispatch_handler(AiConversation.method(:update))
          def clear = dispatch_handler(AiConversation.method(:clear))
        end

        # Rails controller for @molecule/api-resource-api-key.
        class ApiKeysController < BasePlatformController
          def create = dispatch_handler(ApiKeyHandlers.method(:create))
          def list = dispatch_handler(ApiKeyHandlers.method(:list))
          def rotate = dispatch_handler(ApiKeyHandlers.method(:rotate))
          def revoke = dispatch_handler(ApiKeyHandlers.method(:revoke))
        end

        # Rails controller for @molecule/api-resource-notification.
        class NotificationsController < BasePlatformController
          def list = dispatch_handler(Notification.method(:list))
          def unread_count = dispatch_handler(Notification.method(:unread_count))
          def preferences = dispatch_handler(Notification.method(:get_preferences_handler))
          def mark_read = dispatch_handler(Notification.method(:mark_read_handler))
          def mark_all_read = dispatch_handler(Notification.method(:mark_all_read_handler))
          def update_preferences = dispatch_handler(Notification.method(:update_preferences_handler))
          def del = dispatch_handler(Notification.method(:del))
        end

        # Rails controller for @molecule/api-resource-activity-feed.
        class ActivityFeedsController < BasePlatformController
          def log = dispatch_handler(ActivityFeed.method(:log))
          def feed = dispatch_handler(ActivityFeed.method(:feed))
          def unseen = dispatch_handler(ActivityFeed.method(:unseen))
          def seen = dispatch_handler(ActivityFeed.method(:seen))
          def timeline = dispatch_handler(ActivityFeed.method(:timeline))
        end

        # Rails controller for @molecule/api-trash.
        class TrashController < BasePlatformController
          def trash = dispatch_handler(Trash.method(:trash))
          def list = dispatch_handler(Trash.method(:list))
          def trash_count = dispatch_handler(Trash.method(:trash_count))
          def read = dispatch_handler(Trash.method(:read))
          def restore = dispatch_handler(Trash.method(:restore))
          def purge = dispatch_handler(Trash.method(:purge))
        end

        # Rails controller for @molecule/api-resource-version-history.
        class VersionHistoryController < BasePlatformController
          def create = dispatch_handler(VersionHistory.method(:create))
          def list = dispatch_handler(VersionHistory.method(:list))
          def version_count = dispatch_handler(VersionHistory.method(:version_count))
          def read_by_number = dispatch_handler(VersionHistory.method(:read_by_number))
          def read = dispatch_handler(VersionHistory.method(:read))
          def restore = dispatch_handler(VersionHistory.method(:restore))
          def diff = dispatch_handler(VersionHistory.method(:diff))
        end

        # Rails controller for @molecule/api-resource-share.
        class SharesController < BasePlatformController
          def create = dispatch_handler(Share.method(:create))
          def list = dispatch_handler(Share.method(:list))
          def read = dispatch_handler(Share.method(:read))
          def update = dispatch_handler(Share.method(:update))
          def del = dispatch_handler(Share.method(:del))
          def create_link = dispatch_handler(Share.method(:create_link))
          def list_links = dispatch_handler(Share.method(:list_links))
          def resolve_link = dispatch_handler(Share.method(:resolve_link))
          def revoke_link = dispatch_handler(Share.method(:revoke_link))
        end
      end
    end
  end
end
