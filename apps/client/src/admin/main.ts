// Admin page entry (admin.html). Polls GET /api/admin/snapshot over REST; it
// opens no socket and does not use the radio store (src/store).
// Skeleton: the admin-ui worktree replaces this with the real screen.
const root = document.querySelector<HTMLDivElement>('#admin');
if (root) root.textContent = 'admin: not implemented';
