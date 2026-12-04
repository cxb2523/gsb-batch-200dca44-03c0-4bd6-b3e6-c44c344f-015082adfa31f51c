export function encodeView(config) {
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isLegacyView(token) {
  if (!token || token.length > 11000) return false;
  try {
    const binary = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)).version === 1;
  } catch {
    return false;
  }
}
