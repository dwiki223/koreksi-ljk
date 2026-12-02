export interface ParsedNonJsonMarker {
  status: number;
  snippet: string;
}

export function isAuthBridgeUrl(url: string): boolean {
  return url.includes('__cookie_check') || url.includes('applet-auth-bridge');
}

export function isAuthBridgeBody(rawText: string): boolean {
  const lower = rawText.toLowerCase();
  return lower.includes('__cookie_check') || lower.includes('applet-auth-bridge');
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

function isPlaceholderObjectString(text: string): boolean {
  const t = text.trim();
  return t === '' || t === '[object Object]' || t === 'Error: [object Object]';
}

/**
 * Safely converts any thrown value, API payload error object, or JSON-wrapped
 * error string into a clean human-readable message. Never returns "[object Object]".
 */
export function extractReadableErrorMessage(
  input: unknown,
  fallback = 'Terjadi kesalahan saat memproses permintaan.',
  depth = 0,
): string {
  if (depth > 4 || input == null) return fallback;

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (isPlaceholderObjectString(trimmed)) return fallback;

    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      trimmed.includes('{"error":')
    ) {
      const jsonStart = trimmed.indexOf('{');
      if (jsonStart >= 0) {
        try {
          const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
          const extracted = extractReadableErrorMessage(parsed, '', depth + 1);
          if (extracted && !isPlaceholderObjectString(extracted)) {
            return extracted;
          }
        } catch {
          // keep trimmed string
        }
      }
    }
    if (
      trimmed.includes('RESOURCE_EXHAUSTED') ||
      trimmed.includes('exceeded your current quota') ||
      trimmed.includes('GenerateRequestsPerDay')
    ) {
      return 'Kuota gratis harian Gemini AI untuk API key ini sudah habis sementara (batas Free Tier tercapai). Pilih API key berbayar di panel Settings > Secrets untuk menambah kuota, atau coba pindai kembali setelah kuota direset.';
    }
    return trimmed;
  }

  if (input instanceof Error) {
    const msg = extractReadableErrorMessage(input.message, '', depth + 1);
    if (msg && !isPlaceholderObjectString(msg)) return msg;
    const causeMsg = extractReadableErrorMessage(
      (input as Error & { cause?: unknown }).cause,
      '',
      depth + 1,
    );
    return causeMsg || fallback;
  }

  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    for (const key of ['error', 'message', 'detail', 'details', 'statusText', 'reason']) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const nested = extractReadableErrorMessage(obj[key], '', depth + 1);
        if (nested && !isPlaceholderObjectString(nested)) {
          return nested;
        }
      }
    }
    try {
      const serialized = JSON.stringify(obj);
      if (serialized && serialized !== '{}' && serialized !== '[]') {
        return serialized.slice(0, 260);
      }
    } catch {
      return fallback;
    }
    return fallback;
  }

  const primitive = String(input).trim();
  return isPlaceholderObjectString(primitive) ? fallback : primitive;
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
