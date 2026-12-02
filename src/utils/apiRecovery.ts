export interface ParsedNonJsonMarker {
  status: number;
  snippet: string;
}

export function isAuthBridgeUrl(url: string): boolean {
  return url.includes('__cookie_check') || url.includes('applet-auth-bridge');
}

export function isAuthBridgeBody(rawText: string): boolean {
  const lower = rawText.toLowerCase();
  return (
    lower.includes('__cookie_check') ||
    lower.includes('applet-auth-bridge')
  );
}

export function parseNonJsonMarker(message: string): ParsedNonJsonMarker | null {
  if (!message.startsWith('NON_JSON_HTTP_')) return null;
  const match = message.match(/^NON_JSON_HTTP_(\d+)::(.*)$/);
  if (!match) return null;
  return {
    status: Number(match[1] || 0),
    snippet: match[2] || '',
  };
}

export function formatApiRecoveryError(params: {
  backendReachable: boolean;
  status: number;
  snippet: string;
}): string {
  const { backendReachable, status, snippet } = params;
  const quotedSnippet = snippet ? `: "${snippet}"` : '';

  if (!backendReachable && status === 404) {
    return `Endpoint server OCR tidak ditemukan di alamat ini (HTTP 404${quotedSnippet}). Muat ulang (Refresh) halaman pratinjau AI Studio dan pastikan Anda membuka halaman Pratinjau aktif (bukan tautan Shared yang belum dipublikasikan atau tab lama yang kedaluwarsa).`;
  }

  return `Koneksi ke server AI sempat terputus atau waktu pemrosesan habis (HTTP ${status || 504}${quotedSnippet}). Muat ulang (Refresh) halaman lalu klik tombol scan sekali lagi.`;
}
