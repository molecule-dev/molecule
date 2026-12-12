# frozen_string_literal: true

require_relative 'ai_models'
require_relative 'ai_conversation'
require_relative 'api_key'
require_relative 'notification'
require_relative 'activity_feed'
require_relative 'trash_handlers'
require_relative 'version_history_handlers'
require_relative 'share_handlers'

module Molecule
  module Resources
    module Platform
      # Declarative Rails route definitions and Engine mounter for all 8 platform resources.
      module Routes
        CTRL = 'molecule/resources/platform'
        ENGINE_ROUTES = [
          [:get, '/ai/models', "#{CTRL}/ai_models#list"],
          [:post, '/projects/:project_id/chat', "#{CTRL}/ai_conversations#chat"],
          [:get, '/projects/:project_id/chat', "#{CTRL}/ai_conversations#history"],
          [:delete, '/projects/:project_id/chat', "#{CTRL}/ai_conversations#clear"],
          [:post, '/api-keys', "#{CTRL}/api_keys#create"],
          [:get, '/api-keys', "#{CTRL}/api_keys#list"],
          [:post, '/api-keys/:id/rotate', "#{CTRL}/api_keys#rotate"],
          [:delete, '/api-keys/:id', "#{CTRL}/api_keys#revoke"],
          [:get, '/notifications', "#{CTRL}/notifications#list"],
          [:get, '/notifications/unread-count', "#{CTRL}/notifications#unread_count"],
          [:get, '/notifications/preferences', "#{CTRL}/notifications#preferences"],
          [:post, '/notifications/:id/read', "#{CTRL}/notifications#mark_read"],
          [:post, '/notifications/read-all', "#{CTRL}/notifications#mark_all_read"],
          [:put, '/notifications/preferences', "#{CTRL}/notifications#update_preferences"],
          [:delete, '/notifications/:id', "#{CTRL}/notifications#del"],
          [:post, '/activities', "#{CTRL}/activity_feeds#log"],
          [:get, '/activities/feed', "#{CTRL}/activity_feeds#feed"],
          [:get, '/activities/unseen', "#{CTRL}/activity_feeds#unseen"],
          [:post, '/activities/seen', "#{CTRL}/activity_feeds#seen"],
          [:get, '/activities/:resource_type/:resource_id', "#{CTRL}/activity_feeds#timeline"],
          [:post, '/:resource_type/:resource_id/trash', "#{CTRL}/trash#trash"],
          [:get, '/trash', "#{CTRL}/trash#list"],
          [:get, '/trash/count', "#{CTRL}/trash#trash_count"],
          [:get, '/trash/:trash_id', "#{CTRL}/trash#read"],
          [:post, '/trash/:trash_id/restore', "#{CTRL}/trash#restore"],
          [:post, '/trash/:trash_id/purge', "#{CTRL}/trash#purge"],
          [:post, '/:resource_type/:resource_id/versions', "#{CTRL}/version_history#create"],
          [:get, '/:resource_type/:resource_id/versions', "#{CTRL}/version_history#list"],
          [:get, '/:resource_type/:resource_id/versions/count', "#{CTRL}/version_history#version_count"],
          [:get, '/:resource_type/:resource_id/versions/:version', "#{CTRL}/version_history#read_by_number"],
          [:get, '/versions/:version_id', "#{CTRL}/version_history#read"],
          [:post, '/versions/:version_id/restore', "#{CTRL}/version_history#restore"],
          [:get, '/versions/:from_version_id/diff/:to_version_id', "#{CTRL}/version_history#diff"],
          [:get, '/resource-shares/:resource_type/:resource_id', "#{CTRL}/shares#list"],
          [:get, '/resource-shares/:resource_type/:resource_id/role', "#{CTRL}/shares#read"],
          [:get, '/resource-share-links/resolve/:slug', "#{CTRL}/shares#resolve_link"],
          [:get, '/resource-share-links/:resource_type/:resource_id', "#{CTRL}/shares#list_links"]
        ].freeze

        @mounted = false

        class << self
          def mounted? = @mounted

          def all
            AiModels::ROUTES + AiConversation::ROUTES + ApiKey::ROUTES + Notification::ROUTES +
              ActivityFeed::ROUTES + Trash::ROUTES + VersionHistory::ROUTES + Share::ROUTES
          end

          def draw(mapper)
            ENGINE_ROUTES.each { |verb, path, target| mapper.public_send(verb, path, to: target) }
          end

          def mount!(engine = Molecule::Engine)
            return if @mounted

            engine.routes.append { Routes.draw(self) }
            @mounted = true
          end
        end
      end
    end
  end
end
