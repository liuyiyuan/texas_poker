/**
 * 极简 hash 路由。navigate 在目标与当前相同时主动触发一次 hashchange，
 * 避免"已经在 /lobby 再跳 /lobby 不刷新"的问题。
 */
export function navigate(path: string): void {
  const next = path.startsWith('#') ? path : `#${path}`;
  if (location.hash === next) {
    window.dispatchEvent(new Event('hashchange'));
    return;
  }
  location.hash = next;
}

export function currentPath(): string {
  return location.hash.replace(/^#/, '') || '/lobby';
}
