// The one rule for what a read says about the author of a comment: a CMS
// account, a website reader, or a guest name held on the comment itself. Every
// read of a comment's author goes through these fragments, the comment reads
// and the activity feed alike. They expect the comment under the alias `c`.
// Note: columns are named one by one. `guest_email`, `firebase_uid`,
// `staff_user_id` and every account column but the name and avatar are never
// selected, so they cannot reach a response.
// The staff answer is worked out at each read: a reader whose linked account is
// verified and a writer or admin now, or such an account writing directly.
export const COMMENT_AUTHOR_NAME = `COALESCE(c.guest_name, r.display_name, u.display_name, u.nickname, u.first_name, 'User')`
export const COMMENT_AUTHOR_AVATAR = `COALESCE(r.avatar_url, u.avatar_url)`
export const COMMENT_AUTHOR_IS_STAFF = `(su.id IS NOT NULL OR COALESCE(u.is_verified AND u.role IN ('writer', 'admin'), false))`
/** The account id, else the reader id, else (a guest) the comment's own id. */
export const COMMENT_AUTHOR_ID = `COALESCE(c.user_id, c.reader_id, c.id)`

export const COMMENT_AUTHOR_JOINS = `LEFT JOIN users u ON u.id = c.user_id
       LEFT JOIN readers r ON r.id = c.reader_id
       LEFT JOIN users su ON su.id = r.staff_user_id AND su.is_verified AND su.role IN ('writer', 'admin')`

export type CommentAuthorKind = 'account' | 'reader' | 'guest'

/** The kind follows from which author column is set (one is, by `comments_one_author_check`). */
export function commentAuthorKind(row: {
  user_id: string | null
  reader_id: string | null
}): CommentAuthorKind {
  if (row.user_id) return 'account'
  if (row.reader_id) return 'reader'
  return 'guest'
}
