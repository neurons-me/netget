// What the Apps-in-the-tree view shows for one row's state (TreeApps.jsx). Plain JS so tests import it without MUI.
export function appState(app) {
  // a door of this installation (a monad) owns localhost/apps/<name>: the app is declared but not reached there
  if (app.adminDoorConflict) return { label: 'name taken by a door on localhost', color: 'error' };
  if (app.releaseOnThisMachine === false) return { label: 'release missing here', color: 'warning' };
  if (app.releaseOnThisMachine === true) return { label: 'live', color: 'success' };
  return { label: 'process', color: 'default' };
}

// Where a user's app answers: the user's own host (<handle>.<root>), on this page's scheme and port. The port is
// transport (NRP rule 1): the same app answers on any port the gateway listens on; this one is simply the one in use.
export function userAppUrl(owner, appPath, location = globalThis.location) {
  const protocol = location?.protocol || 'http:';
  const port = location?.port ? `:${location.port}` : '';
  return `${protocol}//${owner}${port}${appPath}`;
}

// Why a name is not served, in words (TreeApps.jsx, UserApps.jsx).
export const NOT_SERVED_REASONS = {
  NOT_DECLARED: 'the root approved it, but its owner has not declared it',
  CONFIG_CHANGED: 'its owner changed the entry kind after the root approved it',
  INVALID_RECORD: 'the record is not valid',
  ROOT_DECLARES_IT: 'the root has its own app of this name',
  REMOVED: 'removed',
  NEEDS_ROOT_APPROVAL: 'a process app: the root has not approved it for this user',
  COVERED_BY_USER: "the user's own app of this name takes its place",
};
