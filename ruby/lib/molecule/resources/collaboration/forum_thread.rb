# frozen_string_literal: true

require_relative 'forum_thread/router'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-forum-thread (1.1.1).
      module ForumThread
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def create_forum_thread_router(is_moderator_for: nil)
            router = Router.new
            Routes.mount_forum_thread_routes(router, is_moderator_for:)
            router
          end
        end
      end
    end
  end
end
