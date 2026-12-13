defmodule Molecule.Resources.Reputation do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-reputation`.
  Computes reputation levels from configurable thresholds, records score
  events, and idempotently awards/revokes user badges.
  """
  alias Molecule.Resources.Store

  @default_thresholds [0, 100, 500, 1000, 5000]

  def default_level_thresholds, do: @default_thresholds

  def compute_level(score, thresholds \\ @default_thresholds)
      when is_number(score) and is_list(thresholds) do
    if score < 0 or thresholds == [] do
      0
    else
      thresholds
      |> Enum.with_index()
      |> Enum.reduce(0, fn {t, idx}, acc -> if score >= t, do: idx, else: acc end)
    end
  end

  def record_event(store, user_id, kind, delta, source \\ %{}) do
    now = Store.now_iso()

    event =
      Store.put(store, :reputation_events, %{
        "id" => Store.uuid(),
        "userId" => user_id,
        "kind" => kind,
        "delta" => delta,
        "sourceId" => source["sourceId"],
        "metadata" => source["metadata"],
        "createdAt" => now
      })

    existing = get_score(store, user_id)
    next_score = existing["score"] + delta
    next_level = compute_level(next_score)

    score_row = %{
      "userId" => user_id,
      "score" => next_score,
      "level" => next_level,
      "updatedAt" => now
    }

    Store.upsert(store, :reputation_scores, &(&1["userId"] == user_id), score_row)
    %{"event" => event, "score" => score_row}
  end

  def get_score(store, user_id) do
    Store.list(store, :reputation_scores)
    |> Enum.find(&(&1["userId"] == user_id))
    |> Kernel.||(%{
      "userId" => user_id,
      "score" => 0,
      "level" => 0,
      "updatedAt" => "1970-01-01T00:00:00.000Z"
    })
  end

  def award_badge(store, user_id, badge_kind) do
    case Store.list(store, :badges)
         |> Enum.find(&(&1["userId"] == user_id and &1["kind"] == badge_kind)) do
      nil ->
        Store.put(store, :badges, %{
          "id" => Store.uuid(),
          "userId" => user_id,
          "kind" => badge_kind,
          "awardedAt" => Store.now_iso()
        })

      existing ->
        existing
    end
  end

  def revoke_badge(store, user_id, badge_kind) do
    Store.delete(store, :badges, &(&1["userId"] == user_id and &1["kind"] == badge_kind)) > 0
  end
end

defmodule Molecule.Resources.ActivityFeed do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-activity-feed`.
  Logs global/resource activity events, serves paginated feeds and timelines,
  and tracks per-user unseen counts via high-water mark.
  """
  alias Molecule.Resources.Store

  def log_activity(store, actor_id, data) do
    Store.put(store, :activities, %{
      "id" => Store.uuid(),
      "actorId" => actor_id,
      "action" => data["action"],
      "resourceType" => data["resourceType"],
      "resourceId" => data["resourceId"],
      "metadata" => data["metadata"],
      "createdAt" => data["createdAt"] || Store.now_iso()
    })
  end

  def get_feed(store, _user_id, opts \\ %{}) do
    limit = min(500, max(1, opts["limit"] || 20))
    offset = max(0, opts["offset"] || 0)

    rows =
      store
      |> Store.list(:activities)
      |> Enum.filter(fn a ->
        (opts["resourceType"] == nil or a["resourceType"] == opts["resourceType"]) and
          (opts["action"] == nil or a["action"] == opts["action"])
      end)
      |> Enum.sort_by(& &1["createdAt"], :desc)

    %{
      "data" => rows |> Enum.drop(offset) |> Enum.take(limit),
      "total" => length(rows),
      "limit" => limit,
      "offset" => offset
    }
  end

  def mark_seen(store, user_id, up_to_id) do
    Store.upsert(store, :activity_seen, &(&1["userId"] == user_id), %{
      "userId" => user_id,
      "lastSeenActivityId" => up_to_id,
      "updatedAt" => Store.now_iso()
    })
  end

  def get_unseen_count(store, user_id) do
    acts = Store.list(store, :activities)
    seen = Store.list(store, :activity_seen) |> Enum.find(&(&1["userId"] == user_id))
    marker = if seen, do: Enum.find(acts, &(&1["id"] == seen["lastSeenActivityId"])), else: nil

    if marker == nil do
      length(acts)
    else
      Enum.count(acts, &(&1["createdAt"] > marker["createdAt"]))
    end
  end
end

defmodule Molecule.Resources.AiConversation do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-ai-conversation`.
  Persists per-project chat message histories, AI context blobs, and attachment mapping.
  """
  alias Molecule.Resources.Store

  def map_attachment(%{"mediaType" => mt} = att) when is_binary(mt) do
    cond do
      String.starts_with?(mt, "image/") -> Map.put(att, "type", "image")
      mt == "application/pdf" -> Map.put(att, "type", "document")
      String.starts_with?(mt, "audio/") -> Map.put(att, "type", "audio")
      String.starts_with?(mt, "video/") -> Map.put(att, "type", "video")
      true -> %{"type" => "text", "text" => "[Unsupported attachment: #{att["filename"] || mt}]"}
    end
  end

  def append_message(store, project_id, role, content) do
    now = Store.now_iso()
    msg = %{"role" => role, "content" => content, "timestamp" => now}

    existing =
      store
      |> Store.list(:conversations)
      |> Enum.filter(&(&1["projectId"] == project_id))
      |> Enum.sort_by(&{&1["createdAt"], &1["id"]})
      |> List.first()

    if existing do
      Store.update(store, :conversations, &(&1["id"] == existing["id"]), fn c ->
        %{c | "messages" => c["messages"] ++ [msg], "updatedAt" => now}
      end)
    else
      Store.put(store, :conversations, %{
        "id" => Store.uuid(),
        "projectId" => project_id,
        "messages" => [msg],
        "aiContext" => %{},
        "createdAt" => now,
        "updatedAt" => now
      })
    end
  end

  def history(store, project_id) do
    conv =
      store
      |> Store.list(:conversations)
      |> Enum.filter(&(&1["projectId"] == project_id))
      |> Enum.sort_by(&{&1["createdAt"], &1["id"]})
      |> List.first()

    %{"messages" => if(conv, do: conv["messages"], else: [])}
  end

  def clear(store, project_id, conv_id \\ nil) do
    convs = Store.list(store, :conversations) |> Enum.filter(&(&1["projectId"] == project_id))

    cond do
      conv_id != nil ->
        Store.delete(
          store,
          :conversations,
          &(&1["id"] == conv_id and &1["projectId"] == project_id)
        )

        :ok

      length(convs) > 1 ->
        {:error, "conversation.error.idRequired"}

      true ->
        Store.delete(store, :conversations, &(&1["projectId"] == project_id))
        :ok
    end
  end
end

defmodule Molecule.Resources.Article do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-article`.
  Manages articles with reserved-slug collision avoidance, draft privacy,
  ordered deduplicated tags, and favorite toggling.
  """
  alias Molecule.Resources.Store

  @reserved MapSet.new(["feed", "tags"])

  def reserved_slugs, do: @reserved

  def unique_slug(store, title, exclude_id \\ nil) do
    base =
      title
      |> Molecule.Slug.slugify()
      |> then(&if(&1 == "", do: "article", else: &1))

    taken =
      store
      |> Store.list(:articles)
      |> Enum.reject(&(&1["id"] == exclude_id))
      |> MapSet.new(& &1["slug"])

    find_free_slug(base, taken, 1)
  end

  defp find_free_slug(base, taken, n) do
    cand = if n == 1, do: base, else: "#{base}-#{n}"

    if MapSet.member?(@reserved, cand) or MapSet.member?(taken, cand) do
      find_free_slug(base, taken, n + 1)
    else
      cand
    end
  end

  def create_article(store, author_id, input) do
    now = Store.now_iso()
    status = input["status"] || "published"

    tags =
      (input["tagList"] || [])
      |> Enum.map(&String.trim/1)
      |> Enum.reject(&(&1 == ""))
      |> Enum.uniq()

    Store.put(store, :articles, %{
      "id" => Store.uuid(),
      "slug" => unique_slug(store, input["title"]),
      "title" => String.trim(input["title"]),
      "description" => input["description"] || "",
      "body" => String.trim(input["body"]),
      "tagList" => tags,
      "authorId" => author_id,
      "status" => status,
      "publishedAt" => if(status == "published", do: now, else: nil),
      "metadata" => input["metadata"] || %{},
      "favorites" => [],
      "createdAt" => now,
      "updatedAt" => now
    })
  end

  def get_by_slug(store, slug, viewer_id \\ nil) do
    case Store.list(store, :articles) |> Enum.find(&(&1["slug"] == slug)) do
      nil -> nil
      %{"status" => "draft", "authorId" => aid} when aid != viewer_id -> nil
      art -> art
    end
  end

  def update_article(store, slug, user_id, patch) do
    art = Store.list(store, :articles) |> Enum.find(&(&1["slug"] == slug))

    cond do
      art == nil ->
        {:error, :not_found}

      art["authorId"] != user_id and art["status"] == "draft" ->
        {:error, :not_found}

      art["authorId"] != user_id ->
        {:error, :forbidden}

      true ->
        preserve = patch["preserveSlug"]

        keep_slug =
          preserve == true or
            (preserve == "published" and
               (art["status"] == "published" or art["publishedAt"] != nil))

        new_title = patch["title"] || art["title"]

        new_slug =
          if patch["title"] && not keep_slug,
            do: unique_slug(store, new_title, art["id"]),
            else: art["slug"]

        next_status = patch["status"] || art["status"]

        pub_at =
          if next_status == "published", do: art["publishedAt"] || Store.now_iso(), else: nil

        updated =
          Store.update(store, :articles, &(&1["id"] == art["id"]), fn a ->
            %{
              a
              | "title" => new_title,
                "slug" => new_slug,
                "description" => Map.get(patch, "description", a["description"]),
                "body" => Map.get(patch, "body", a["body"]),
                "status" => next_status,
                "publishedAt" => pub_at,
                "updatedAt" => Store.now_iso()
            }
          end)

        {:ok, updated}
    end
  end

  def popular_tags(store, limit \\ 20) do
    store
    |> Store.list(:articles)
    |> Enum.filter(&(&1["status"] == "published"))
    |> Enum.flat_map(& &1["tagList"])
    |> Enum.frequencies()
    |> Enum.sort_by(fn {tag, cnt} -> {-cnt, tag} end)
    |> Enum.take(limit)
    |> Enum.map(fn {tag, cnt} -> %{"tag" => tag, "count" => cnt} end)
  end
end

defmodule Molecule.Resources.ForumThread do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-forum-thread`.
  Forum discussions with nested replies, lock/archive enforcement, soft-deleted
  reply tombstones, and idempotent +1/-1 voting.
  """
  alias Molecule.Resources.Store

  @statuses ~w(open closed locked archived)
  def statuses, do: @statuses

  def create_thread(store, author_id, input) do
    now = Store.now_iso()

    Store.put(store, :forum_threads, %{
      "id" => Store.uuid(),
      "author_id" => author_id,
      "category_id" => input["category_id"],
      "title" => input["title"],
      "body" => input["body"],
      "slug" => Molecule.Slug.slugify(input["title"]),
      "status" => "open",
      "is_pinned" => false,
      "vote_score" => 0,
      "reply_count" => 0,
      "view_count" => 0,
      "last_activity_at" => now,
      "created_at" => now,
      "updated_at" => now
    })
  end

  def create_reply(store, thread_id, author_id, body, parent_reply_id \\ nil) do
    t = Store.list(store, :forum_threads) |> Enum.find(&(&1["id"] == thread_id))

    cond do
      t == nil or t["status"] in ["locked", "archived"] ->
        {:error, :locked}

      true ->
        now = Store.now_iso()

        reply =
          Store.put(store, :forum_replies, %{
            "id" => Store.uuid(),
            "thread_id" => thread_id,
            "parent_reply_id" => parent_reply_id,
            "author_id" => author_id,
            "body" => body,
            "vote_score" => 0,
            "is_deleted" => false,
            "created_at" => now,
            "updated_at" => now
          })

        Store.update(store, :forum_threads, &(&1["id"] == thread_id), fn th ->
          %{th | "reply_count" => th["reply_count"] + 1, "last_activity_at" => now}
        end)

        {:ok, reply}
    end
  end

  def cast_vote(store, user_id, target_type, target_id, value) when value in [-1, 1] do
    existing =
      Store.list(store, :forum_votes)
      |> Enum.find(
        &(&1["user_id"] == user_id and &1["target_type"] == target_type and
            &1["target_id"] == target_id)
      )

    delta = if existing, do: value - existing["value"], else: value

    if delta != 0 do
      Store.upsert(
        store,
        :forum_votes,
        &(&1["user_id"] == user_id and &1["target_type"] == target_type and
            &1["target_id"] == target_id),
        %{
          "user_id" => user_id,
          "target_type" => target_type,
          "target_id" => target_id,
          "value" => value
        }
      )

      tbl = if target_type == "thread", do: :forum_threads, else: :forum_replies

      updated =
        Store.update(
          store,
          tbl,
          &(&1["id"] == target_id),
          &Map.update!(&1, "vote_score", fn s -> s + delta end)
        )

      %{"score" => updated["vote_score"]}
    else
      tbl = if target_type == "thread", do: :forum_threads, else: :forum_replies
      cur = Store.list(store, tbl) |> Enum.find(&(&1["id"] == target_id))
      %{"score" => cur["vote_score"]}
    end
  end

  def delete_reply(store, reply_id) do
    Store.update(store, :forum_replies, &(&1["id"] == reply_id), fn r ->
      %{r | "is_deleted" => true, "body" => "[deleted]", "updated_at" => Store.now_iso()}
    end)
  end
end

defmodule Molecule.Resources.Message do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-message`.
  Canonical 1:1 direct-message threads with per-participant unread counters,
  message editing, and soft-delete tombstones.
  """
  alias Molecule.Resources.Store

  def thread_room_id(id), do: "thread:#{id}"

  def canonicalise_participants(a, b) do
    if a == b, do: raise("message.error.selfThread")
    if a < b, do: {a, b}, else: {b, a}
  end

  def get_or_create_thread(store, a, b) do
    {pa, pb} = canonicalise_participants(a, b)

    case Store.list(store, :message_threads)
         |> Enum.find(&(&1["participantAId"] == pa and &1["participantBId"] == pb)) do
      nil ->
        now = Store.now_iso()

        Store.put(store, :message_threads, %{
          "id" => Store.uuid(),
          "participantAId" => pa,
          "participantBId" => pb,
          "lastMessageAt" => nil,
          "unreadCountA" => 0,
          "unreadCountB" => 0,
          "createdAt" => now,
          "updatedAt" => now
        })

      existing ->
        existing
    end
  end

  def send_message(store, thread_id, sender_id, body, attachments \\ []) do
    now = Store.now_iso()

    msg =
      Store.put(store, :messages, %{
        "id" => Store.uuid(),
        "threadId" => thread_id,
        "senderId" => sender_id,
        "body" => body,
        "attachments" => attachments,
        "createdAt" => now,
        "editedAt" => nil,
        "deletedAt" => nil
      })

    Store.update(store, :message_threads, &(&1["id"] == thread_id), fn th ->
      if th["participantAId"] == sender_id do
        %{
          th
          | "unreadCountB" => th["unreadCountB"] + 1,
            "lastMessageAt" => now,
            "updatedAt" => now
        }
      else
        %{
          th
          | "unreadCountA" => th["unreadCountA"] + 1,
            "lastMessageAt" => now,
            "updatedAt" => now
        }
      end
    end)

    msg
  end

  def mark_read(store, thread_id, reader_id) do
    Store.update(store, :message_threads, &(&1["id"] == thread_id), fn th ->
      cond do
        th["participantAId"] == reader_id ->
          %{th | "unreadCountA" => 0, "updatedAt" => Store.now_iso()}

        th["participantBId"] == reader_id ->
          %{th | "unreadCountB" => 0, "updatedAt" => Store.now_iso()}

        true ->
          th
      end
    end)
  end

  def total_unread_count(store, user_id) do
    store
    |> Store.list(:message_threads)
    |> Enum.reduce(0, fn th, acc ->
      cond do
        th["participantAId"] == user_id -> acc + th["unreadCountA"]
        th["participantBId"] == user_id -> acc + th["unreadCountB"]
        true -> acc
      end
    end)
  end

  def delete_message(store, message_id, sender_id) do
    Store.update(
      store,
      :messages,
      &(&1["id"] == message_id and &1["senderId"] == sender_id and &1["deletedAt"] == nil),
      fn m ->
        %{m | "body" => "", "attachments" => [], "deletedAt" => Store.now_iso()}
      end
    )
  end
end

defmodule Molecule.Resources.Thread do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-thread`.
  Creator-owned discussion threads with close gating, ordered messages, and unread status.
  """
  alias Molecule.Resources.Store

  def create_thread(store, creator_id, input) do
    now = Store.now_iso()

    Store.put(store, :threads, %{
      "id" => Store.uuid(),
      "title" => input["title"],
      "creatorId" => creator_id,
      "resourceType" => input["resourceType"],
      "resourceId" => input["resourceId"],
      "closed" => false,
      "createdAt" => now,
      "updatedAt" => now
    })
  end

  def add_message(store, thread_id, user_id, body) do
    th =
      Store.list(store, :threads)
      |> Enum.find(&(&1["id"] == thread_id and &1["creatorId"] == user_id))

    if th == nil or th["closed"] == true do
      {:error, :closed_or_not_found}
    else
      now = Store.now_iso()

      msg =
        Store.put(store, :thread_messages, %{
          "id" => Store.uuid(),
          "threadId" => thread_id,
          "userId" => user_id,
          "body" => body,
          "editedAt" => nil,
          "createdAt" => now,
          "updatedAt" => now
        })

      Store.update(store, :threads, &(&1["id"] == thread_id), &Map.put(&1, "updatedAt", now))
      {:ok, msg}
    end
  end

  def mark_read(store, thread_id, user_id, last_msg_id) do
    Store.upsert(
      store,
      :thread_read,
      &(&1["threadId"] == thread_id and &1["userId"] == user_id),
      %{
        "threadId" => thread_id,
        "userId" => user_id,
        "lastReadMessageId" => last_msg_id,
        "updatedAt" => Store.now_iso()
      }
    )
  end

  def get_unread_count(store, user_id) do
    threads = Store.list(store, :threads) |> Enum.filter(&(&1["creatorId"] == user_id))
    msgs = Store.list(store, :thread_messages)
    reads = Store.list(store, :thread_read)

    Enum.count(threads, fn t ->
      t_msgs = Enum.filter(msgs, &(&1["threadId"] == t["id"]))
      rd = Enum.find(reads, &(&1["threadId"] == t["id"] and &1["userId"] == user_id))
      last_msg = if rd, do: Enum.find(t_msgs, &(&1["id"] == rd["lastReadMessageId"])), else: nil

      Enum.any?(t_msgs, fn m ->
        last_msg == nil or m["createdAt"] > last_msg["createdAt"]
      end)
    end)
  end
end

defmodule Molecule.Resources.Subscriber do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-subscriber`.
  Multi-channel subscription lifecycle (email/sms/webhook) with one-time
  confirm/unsubscribe tokens, idempotent state transitions, and public projection.
  """
  alias Molecule.Resources.Store

  @channels ~w(email sms webhook)
  @statuses ~w(pending confirmed unsubscribed)

  def channels, do: @channels
  def statuses, do: @statuses

  def generate_token(bytes \\ 32),
    do: :crypto.strong_rand_bytes(bytes) |> Base.url_encode64(padding: false)

  def valid_address?("email", addr) when is_binary(addr),
    do: Regex.match?(~r/\A[^\s@]+@[^\s@]+\.[^\s@]+\z/, addr)

  def valid_address?("sms", addr) when is_binary(addr),
    do: Regex.match?(~r/\A\+?[1-9]\d{6,14}\z/, addr)

  def valid_address?("webhook", addr) when is_binary(addr),
    do: Regex.match?(~r/\Ahttps?:\/\/.+/i, addr)

  def valid_address?(_, _), do: false

  def to_public_subscriber(row), do: Map.drop(row, ["confirmToken", "unsubscribeToken"])

  def subscribe(store, input) do
    ch = input["channel"]
    addr = input["address"]
    topic = if input["topic"] in [nil, ""], do: nil, else: input["topic"]

    cond do
      ch not in @channels ->
        {:error, :invalid_channel}

      not valid_address?(ch, addr) ->
        {:error, :invalid_address}

      Enum.any?(
        Store.list(store, :subscribers),
        &(&1["channel"] == ch and &1["address"] == addr and &1["topic"] == topic)
      ) ->
        {:error, :already_exists}

      true ->
        ct = generate_token()
        ut = generate_token()
        now = Store.now_iso()

        row =
          Store.put(store, :subscribers, %{
            "id" => Store.uuid(),
            "channel" => ch,
            "address" => addr,
            "topic" => topic,
            "status" => "pending",
            "confirmToken" => ct,
            "unsubscribeToken" => ut,
            "metadata" => input["metadata"],
            "confirmedAt" => nil,
            "unsubscribedAt" => nil,
            "createdAt" => now,
            "updatedAt" => now
          })

        {:ok,
         %{
           "subscriber" => to_public_subscriber(row),
           "confirmToken" => ct,
           "unsubscribeToken" => ut
         }}
    end
  end

  def confirm(store, token) do
    case Store.list(store, :subscribers) |> Enum.find(&(&1["confirmToken"] == token)) do
      nil ->
        {:error, :invalid_token}

      %{"status" => "unsubscribed"} ->
        {:error, :already_unsubscribed}

      %{"status" => "confirmed"} = s ->
        {:ok, to_public_subscriber(s)}

      s ->
        now = Store.now_iso()

        u =
          Store.update(
            store,
            :subscribers,
            &(&1["id"] == s["id"]),
            &%{&1 | "status" => "confirmed", "confirmedAt" => now, "updatedAt" => now}
          )

        {:ok, to_public_subscriber(u)}
    end
  end

  def unsubscribe(store, token) do
    case Store.list(store, :subscribers) |> Enum.find(&(&1["unsubscribeToken"] == token)) do
      nil ->
        {:error, :invalid_token}

      %{"status" => "unsubscribed"} = s ->
        {:ok, to_public_subscriber(s)}

      s ->
        now = Store.now_iso()

        u =
          Store.update(
            store,
            :subscribers,
            &(&1["id"] == s["id"]),
            &%{&1 | "status" => "unsubscribed", "unsubscribedAt" => now, "updatedAt" => now}
          )

        {:ok, to_public_subscriber(u)}
    end
  end
end

defmodule Molecule.Resources.WikiPage do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-wiki-page`.
  Hierarchical wiki pages scoped to spaces with slug uniqueness, cycle-free
  parent validation, root-to-page breadcrumbs, and recursive subtree deletion.
  """
  alias Molecule.Resources.Store

  def create_space(store, owner_id, input) do
    now = Store.now_iso()

    Store.put(store, :wiki_spaces, %{
      "id" => Store.uuid(),
      "owner_id" => owner_id,
      "name" => input["name"],
      "slug" => input["slug"] || Molecule.Slug.slugify(input["name"]),
      "is_public" => input["is_public"] == true,
      "created_at" => now,
      "updated_at" => now
    })
  end

  def create_page(store, space_id, input) do
    slug = input["slug"] || Molecule.Slug.slugify(input["title"])
    pages = Store.list(store, :wiki_pages)

    cond do
      Enum.any?(pages, &(&1["space_id"] == space_id and &1["slug"] == slug)) ->
        {:error, :slug_conflict}

      input["parent_id"] != nil and
          not Enum.any?(pages, &(&1["id"] == input["parent_id"] and &1["space_id"] == space_id)) ->
        {:error, :invalid_parent}

      true ->
        now = Store.now_iso()

        row =
          Store.put(store, :wiki_pages, %{
            "id" => Store.uuid(),
            "space_id" => space_id,
            "parent_id" => input["parent_id"],
            "slug" => slug,
            "title" => input["title"],
            "body" => input["body"] || "",
            "position" => input["position"] || 0,
            "is_published" => input["is_published"] == true,
            "created_at" => now,
            "updated_at" => now
          })

        {:ok, row}
    end
  end

  def get_breadcrumbs(store, page_id) do
    by_id = Store.list(store, :wiki_pages) |> Map.new(&{&1["id"], &1})
    walk_crumbs(by_id, page_id, [], MapSet.new(), 0)
  end

  defp walk_crumbs(_by_id, nil, acc, _seen, _depth), do: acc
  defp walk_crumbs(_by_id, _id, acc, _seen, depth) when depth >= 10, do: acc

  defp walk_crumbs(by_id, id, acc, seen, depth) do
    case Map.get(by_id, id) do
      nil ->
        acc

      page ->
        if MapSet.member?(seen, id) do
          acc
        else
          crumb = %{"id" => page["id"], "slug" => page["slug"], "title" => page["title"]}
          walk_crumbs(by_id, page["parent_id"], [crumb | acc], MapSet.put(seen, id), depth + 1)
        end
    end
  end
end

defmodule Molecule.Resources.JournalEntry do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-journal-entry`.
  Private journal entries with mood scoring, preview truncation, consecutive
  UTC day streak calculation, and JSON/CSV/TXT export formatting.
  """
  alias Molecule.Resources.Store

  @score_by_level %{"radiant" => 5, "good" => 4, "neutral" => 3, "low" => 2, "struggling" => 1}
  @level_by_score %{5 => "radiant", 4 => "good", 3 => "neutral", 2 => "low", 1 => "struggling"}

  def score_by_level, do: @score_by_level
  def level_by_score(score), do: Map.get(@level_by_score, score)

  def shape_entry(row) do
    collapsed = (row["body"] || "") |> String.replace(~r/\s+/, " ") |> String.trim()

    preview =
      if String.length(collapsed) > 200 do
        String.slice(collapsed, 0, 197) <> "…"
      else
        collapsed
      end

    Map.put(row, "preview", preview)
  end

  def create_entry(store, user_id, input) do
    body = input["body"] || ""
    words = body |> String.split(~r/\s+/, trim: true) |> length()
    now = input["written_at"] || Store.now_iso()

    row =
      Store.put(store, :journal_entries, %{
        "id" => Store.uuid(),
        "user_id" => user_id,
        "written_at" => now,
        "title" => input["title"],
        "body" => body,
        "mood" => input["mood"],
        "mood_score" => Map.get(@score_by_level, input["mood"]),
        "tags" => input["tags"] || [],
        "word_count" => words,
        "is_private" => true,
        "created_at" => now,
        "updated_at" => now
      })

    shape_entry(row)
  end

  def compute_streak(dates, today \\ Date.utc_today()) when is_list(dates) do
    day_set =
      dates
      |> Enum.map(fn
        %Date{} = d -> d
        iso when is_binary(iso) -> Date.from_iso8601!(String.slice(iso, 0, 10))
      end)
      |> MapSet.new()

    start_offset = if MapSet.member?(day_set, today), do: 0, else: 1
    count_consecutive(day_set, Date.add(today, -start_offset), 0)
  end

  defp count_consecutive(day_set, day, acc) do
    if MapSet.member?(day_set, day) do
      count_consecutive(day_set, Date.add(day, -1), acc + 1)
    else
      acc
    end
  end
end
