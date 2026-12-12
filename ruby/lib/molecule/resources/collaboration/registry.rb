# frozen_string_literal: true

require_relative 'workspace'
require_relative 'project'
require_relative 'template'
require_relative 'feature_flag'
require_relative 'status_page'
require_relative 'subscriber'
require_relative 'forum_thread'

module Molecule
  module Resources
    module Collaboration
      # Central registry for all 7 collaboration resource packages.
      module Registry
        RESOURCES = [Workspace, Project, Template, FeatureFlag, StatusPage, Subscriber, ForumThread].freeze

        module_function

        def prepare_all(db = nil)
          RESOURCES.each { |mod| mod.prepare(db) }
        end

        def build_declarative_router(mod, handler_map = nil)
          map = handler_map || mod.request_handler_map
          router = Router.new
          mod::ROUTES.each do |route|
            mws = Array(route[:middlewares]).filter_map { |name| map[name] }
            router.public_send(route[:method], route[:path], *mws, map.fetch(route[:handler]))
          end
          router
        end

        def mount_rails_routes(mapper)
          mount_declarative_to_rails(mapper)
          mapper.mount FeatureFlag.create_feature_flag_router => '/flags'
          mapper.mount ForumThread.create_forum_thread_router => '/forum-threads'
        end

        def mount_declarative_to_rails(mapper)
          [
            [Workspace, Workspace.request_handler_map],
            [Project, Project.request_handler_map],
            [Template, Template.request_handler_map],
            [StatusPage, StatusPage.create_request_handler_map],
            [Subscriber, Subscriber.request_handler_map]
          ].each do |mod, map|
            app = build_declarative_router(mod, map)
            mod::ROUTES.each { |r| mapper.match r[:path], via: [r[:method].to_sym], to: app }
          end
        end
      end
    end
  end
end
