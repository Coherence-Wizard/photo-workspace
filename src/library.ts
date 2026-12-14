import { isAbsolute, relative, sep } from 'node:path';

// Keep the tree sparse. Only expanded branches get DOM nodes, and intermediate
// folders are included even when all of their photos are in child albums.
export function folderTree(root: string, folders: string[]) {
  const children = new Map<string, Set<string>>();
  for (const absolute of folders) {
    const path = relative(root, absolute);
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) continue;
    let parent = '';
    for (const name of path.split(sep)) {
      if (name.startsWith('.')) break;
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(name);
      parent = parent ? parent + '/' + name : name;
    }
  }
  return children;
}
