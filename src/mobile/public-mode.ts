/**
 * The web build opened from Insider («ИИ-чат», super-admins): the same MPI Remote, but on the public channel of the
 * editor's owner and with only the chats marked «👥 публичный». Turned on by `?public` in the address (remembered) or
 * by being served from a …/mpi-public/ path.
 */
export const PUBLIC: boolean = (() => {
  const q = new URLSearchParams(location.search);
  if (q.has('public')) localStorage.setItem('mpi.public', '1');
  return q.has('public') || /mpi-public/.test(location.pathname) || localStorage.getItem('mpi.public') === '1';
})();

(window as any).__mpiPublic = PUBLIC;

/** In the web build the sign-in comes back to this very page (no app scheme to hand the code to). */
export const WEB_REDIRECT = location.origin + location.pathname;
