import { createCommentRouter } from '@molecule/api-resource-comment/express'

// Set `allowGuestComments: true` on public sites (such as blogs) so
// unauthenticated readers may post by supplying `authorName` (rate-limited;
// signed-in users always post under their account to prevent spoofing).
// Pass `allowedResourceTypes` to restrict polymorphic targets, or assign
// to a variable to mount custom routes on the returned Express router.
export default createCommentRouter({
  allowGuestComments: false,
})
