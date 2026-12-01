import { type JSX, useState } from 'react'

import { type Comment, ThreadTree } from '@molecule/app-feature-thread-tree-react'

function vote(comments: Comment[], id: string, next: boolean): Comment[] {
  return comments.map((comment) => {
    if (comment.id === id) {
      const delta = Number(next) - Number(Boolean(comment.upvoted))
      return { ...comment, upvoted: next, score: (comment.score ?? 0) + delta }
    }
    return comment.children ? { ...comment, children: vote(comment.children, id, next) } : comment
  })
}

export function CommentsSection(props: {
  initialComments: Comment[]
  onReply: (id: string) => void
}): JSX.Element {
  const [comments, setComments] = useState(props.initialComments)
  return (
    <ThreadTree
      comments={comments}
      onReply={props.onReply}
      onUpvote={(id, next) => setComments((previous) => vote(previous, id, next))}
    />
  )
}
