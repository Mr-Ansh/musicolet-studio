function isWindowsLikePath(p: string): boolean {
  const trimmed = p.trim();
  return /^[a-zA-Z]:([\\/]|$)/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.includes("\\");
}

export function getPathSeparator(p: string): "/" | "\\" {
  return isWindowsLikePath(p) ? "\\" : "/";
}

export function normalizeFolderPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (isWindowsLikePath(trimmed)) {
    let s = trimmed.replace(/\//g, "\\");
    if (s.startsWith("\\\\?\\UNC\\")) {
      s = `\\\\${s.slice(8)}`;
    } else if (s.startsWith("\\\\?\\")) {
      s = s.slice(4);
    }
    if (/^[a-zA-Z]:\\+$/.test(s)) {
      return `${s.slice(0, 2)}\\`;
    }
    if (/^[a-zA-Z]:$/.test(s)) {
      return `${s}\\`;
    }
    if (s.startsWith("\\\\")) {
      return s.replace(/\\+$/, "");
    }
    return s.length > 3 ? s.replace(/\\+$/, "") : s;
  }

  const collapsed = trimmed.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

export function folderPathKey(raw: string): string {
  const norm = normalizeFolderPath(raw);
  return isWindowsLikePath(norm) ? norm.toLowerCase() : norm;
}

export function isPathUnderFolder(target: string, parent: string): boolean {
  const tNorm = normalizeFolderPath(target);
  const pNorm = normalizeFolderPath(parent);
  if (!pNorm) return false;

  const win = isWindowsLikePath(pNorm) || isWindowsLikePath(tNorm);
  const t = win ? tNorm.toLowerCase() : tNorm;
  const p = win ? pNorm.toLowerCase() : pNorm;
  if (t === p) return true;

  const sep = win ? "\\" : "/";
  const prefix = p.endsWith(sep) ? p : `${p}${sep}`;
  return t.startsWith(prefix);
}

export function getFolderBaseName(raw: string): string {
  const clean = normalizeFolderPath(raw);
  if (!clean) return "";
  if (clean === "/") return "/";
  const sep = getPathSeparator(clean);
  const parts = clean.split(sep).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

export function getRelativePathSegments(fullPath: string, rootPath: string): string[] {
  const normFull = normalizeFolderPath(fullPath);
  const normRoot = normalizeFolderPath(rootPath);
  if (!isPathUnderFolder(normFull, normRoot)) return [];
  const sep = getPathSeparator(normRoot);
  const prefixLen = normRoot.endsWith(sep) ? normRoot.length : normRoot.length + 1;
  const rel = normFull.slice(prefixLen);
  return rel.split(sep).filter(Boolean);
}

export function joinPathChild(parentPath: string, childSegment: string): string {
  const normParent = normalizeFolderPath(parentPath);
  if (!normParent) return childSegment;
  const sep = getPathSeparator(normParent);
  return normParent.endsWith(sep) ? `${normParent}${childSegment}` : `${normParent}${sep}${childSegment}`;
}
