// What the Apps-in-the-tree view shows for one row's state (TreeApps.jsx). Plain JS so tests import it without MUI.
export function appState(app) {
  if (app.releaseOnThisMachine === false) return { label: 'release missing here', color: 'warning' };
  if (app.releaseOnThisMachine === true) return { label: 'live', color: 'success' };
  return { label: 'process', color: 'default' };
}
