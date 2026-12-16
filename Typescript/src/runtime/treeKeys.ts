// treeKeys.ts -- pure helpers for keys in the .me tree, shared by domains and apps. No runtime: importing this starts
// nothing (no monad, no data dir), so pure models (appTree.ts) and their tests can use it alone.
//
// A dot in a key would be a path separator in the tree: `neurons.me` is stored as `neurons__DOT__me`.

/** Reads a branch of a namespace's tree: (namespace, slash path) -> value, or undefined when absent. */
export type TreeReader = (namespace: string, path: string) => Promise<unknown>;

export function escapeTreeKey(name: string): string {
  return name.toLowerCase().trim().replace(/\./g, '__DOT__');
}

export function unescapeTreeKey(key: string): string {
  return key.replace(/__DOT__/g, '.');
}
