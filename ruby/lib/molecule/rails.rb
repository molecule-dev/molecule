# frozen_string_literal: true

require 'rails'
require_relative '../molecule'
require_relative 'engine'
require_relative 'rails/database'
require_relative 'rails/tokens'
require_relative 'rails/presence'
require_relative 'rails/base_controller'
require_relative 'rails/users_controller'
require_relative 'rails/user_account_controller'
require_relative 'rails/recovery_controller'
require_relative 'rails/factor_controller'
require_relative 'rails/resource_access'
require_relative 'rails/comments_controller'
require_relative 'rails/devices_controller'
require_relative 'rails/follows_controller'
require_relative 'rails/articles_controller'
require_relative 'rails/bookmarks_controller'
require_relative 'rails/tags_controller'
require_relative 'rails/tasks_controller'
require_relative 'rails/addresses_controller'
require_relative 'rails/wiki_pages_controller'
require_relative 'rails/notification_preferences_controller'
require_relative 'rails/reputation_controller'
require_relative 'rails/streaks_controller'
require_relative 'rails/reactions_controller'

Molecule::Engine.routes.append do
  post '/follow/:type/:target', to: 'molecule/follows#create'
  delete '/follow/:type/:target', to: 'molecule/follows#destroy'
  get '/:type/:target/followers', to: 'molecule/follows#index'
  get '/following', to: 'molecule/follows#following'
  get '/follow/check/:type/:target', to: 'molecule/follows#check'
  get '/devices/push/public-key', to: 'molecule/devices#push_key'
  get '/devices', to: 'molecule/devices#index'
  get '/devices/:id', to: 'molecule/devices#show'
  patch '/devices/:id', to: 'molecule/devices#update'
  delete '/devices/:id', to: 'molecule/devices#destroy'
end

Molecule::Engine.routes.append do
  get '/realtime', to: ->(env) { Molecule::Bond.require(:realtime).call(env) }
  post '/users', to: 'molecule/users#create'
  post '/users/log-in', to: 'molecule/users#login'
  get '/users/oauth/:provider', to: 'molecule/user_account#oauth_authorize'
  post '/users/log-in/oauth', to: 'molecule/user_account#login_oauth'
  post '/users/payment-notification/:provider', to: 'molecule/user_account#payment_notification'
  post '/users/forgot-password', to: 'molecule/recovery#forgot'
  post '/users/reset-password', to: 'molecule/recovery#reset'
  post '/users/:id/verify-two-factor', to: 'molecule/factor#verify'
  post '/users/logout', to: 'molecule/users#logout'
  get '/users/me', to: 'molecule/users#show', defaults: { id: 'me' }
  get '/users/:id', to: 'molecule/users#show'
  patch '/users/:id', to: 'molecule/users#update'
  patch '/users/:id/plan', to: 'molecule/user_account#update_plan'
  match '/users/:id/verify-payment/:provider', via: %i[get post], to: 'molecule/user_account#verify_payment'
  post '/users/:id/billing-portal/:provider', to: 'molecule/user_account#billing_portal'
  patch '/users/:id/password', to: 'molecule/users#password'
  post '/users/:id/password', to: 'molecule/users#password'
  delete '/users/:id', to: 'molecule/users#destroy'
end

Molecule::Engine.routes.append do
  get '/:type/:target/comments', to: 'molecule/comments#index'
  get '/:type/:target/comments/count', to: 'molecule/comments#count'
  post '/:type/:target/comments', to: 'molecule/comments#create'
  get '/comments/:id', to: 'molecule/comments#show'
  get '/comments/:id/replies', to: 'molecule/comments#replies'
  put '/comments/:id', to: 'molecule/comments#update'
  delete '/comments/:id', to: 'molecule/comments#destroy'
  post '/articles', to: 'molecule/articles#create'
  get '/articles', to: 'molecule/articles#index'
  get '/articles/feed', to: 'molecule/articles#feed'
  get '/articles/tags', to: 'molecule/articles#tags'
  get '/articles/:slug', to: 'molecule/articles#show'
  put '/articles/:slug', to: 'molecule/articles#update'
  delete '/articles/:slug', to: 'molecule/articles#destroy'
  match '/articles/:slug/favorite', via: %i[post delete], to: 'molecule/articles#favorite'
end

Molecule::Engine.routes.append do
  post '/:resource_type/:resource_id/reactions', to: 'molecule/reactions#create'
  get '/:resource_type/:resource_id/reactions', to: 'molecule/reactions#index'
  delete '/:resource_type/:resource_id/reactions', to: 'molecule/reactions#destroy'
end

Molecule::Engine.routes.append do
  post '/bookmarks', to: 'molecule/bookmarks#create'
  get '/bookmarks', to: 'molecule/bookmarks#index'
  get '/bookmarks/folders', to: 'molecule/bookmarks#folders'
  get '/bookmarks/check/:resource_type/:resource_id', to: 'molecule/bookmarks#check'
  delete '/bookmarks/:resource_type/:resource_id', to: 'molecule/bookmarks#destroy'
end

Molecule::Engine.routes.append do
  post '/tags', to: 'molecule/tags#create'
  get '/tags', to: 'molecule/tags#index'
  get '/tags/popular', to: 'molecule/tags#popular'
  get '/tags/:id', to: 'molecule/tags#show'
  patch '/tags/:id', to: 'molecule/tags#update'
  delete '/tags/:id', to: 'molecule/tags#destroy'
  get '/tags/:slug/resources', to: 'molecule/tags#resources'
  post '/:resource_type/:resource_id/tags', to: 'molecule/tags#attach'
  delete '/:resource_type/:resource_id/tags/:tag_id', to: 'molecule/tags#detach'
end

Molecule::Engine.routes.append do
  get '/tasks', to: 'molecule/tasks#index'
  post '/tasks', to: 'molecule/tasks#create'
  post '/tasks/reorder', to: 'molecule/tasks#reorder'
  get '/tasks/:id', to: 'molecule/tasks#show'
  put '/tasks/:id', to: 'molecule/tasks#update'
  delete '/tasks/:id', to: 'molecule/tasks#destroy'
end

Molecule::Engine.routes.append do
  get '/addresses', to: 'molecule/addresses#index'
  post '/addresses', to: 'molecule/addresses#create'
  get '/addresses/:id', to: 'molecule/addresses#show'
  patch '/addresses/:id', to: 'molecule/addresses#update'
  post '/addresses/:id/default', to: 'molecule/addresses#set_default'
  delete '/addresses/:id', to: 'molecule/addresses#destroy'
end

Molecule::Engine.routes.append do
  get '/pages', to: 'molecule/wiki_pages#index'
  get '/pages/by-slug/:space_id/:slug', to: 'molecule/wiki_pages#by_slug'
  get '/pages/:id/breadcrumbs', to: 'molecule/wiki_pages#breadcrumbs'
  get '/pages/:id', to: 'molecule/wiki_pages#show'
  post '/pages', to: 'molecule/wiki_pages#create'
  put '/pages/:id', to: 'molecule/wiki_pages#update'
  delete '/pages/:id', to: 'molecule/wiki_pages#destroy'
end

Molecule::Engine.routes.append do
  get '/me/notification-preferences', to: 'molecule/notification_preferences#show'
  put '/me/notification-preferences', to: 'molecule/notification_preferences#update'
end

Molecule::Engine.routes.append do
  get '/users/:id/reputation', to: 'molecule/reputation#score'
  get '/users/:id/badges', to: 'molecule/reputation#badges'
end

Molecule::Engine.routes.append do
  get '/streaks/:activity_kind', to: 'molecule/streaks#show'
  post '/streaks/:activity_kind', to: 'molecule/streaks#record'
  post '/streaks/:activity_kind/freeze', to: 'molecule/streaks#consume'
end
