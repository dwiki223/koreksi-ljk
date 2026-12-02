export type LjkImageFilterId =
  | 'ljk_scan'
  | 'bw_high_contrast'
  | 'color_enhanced'
  | 'original';

export interface LjkFilterPreset {
  id: LjkImageFilterId;
  label: string;
  shortDesc: string;
  videoFilterClass: string;
}

export const LJK_FILTER_PRESETS: LjkFilterPreset[] = [
  {
    id: 'ljk_scan',
    label: 'Filter Scan LJK',
    shortDesc: 'Kertas cerah, bulatan & tulisan kontras tinggi',
    videoFilterClass: 'contrast-125 brightness-110 saturate-110',
  },
  {
    id: 'bw_high_contrast',
    label: 'Hitam-Putih Tajam',
    shortDesc: 'Hilangkan bayangan & cahaya kuning (OMR)',
    videoFilterClass: 'grayscale contrast-150 brightness-110',
  },
  {
    id: 'color_enhanced',
    label: 'Warna Jernih',
    shortDesc: 'Garis hijau LJK tetap tajam & cerah',
    videoFilterClass: 'contrast-110 brightness-105 saturate-125',
  },
  {
    id: 'original',
    label: 'Asli',
    shortDesc: 'Tanpa filter warna tambahan',
    videoFilterClass: '',
  },
];

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Computes a centered crop rectangle matching the 2-half Landscape LJK Sumatif
 * aspect ratio (1800:1260 = 10:7) within a captured video/image frame.
 */
export function computeLjkCropRect(
  sourceWidth: number,
  sourceHeight: number,
  targetAspect = 1800 / 1260,
  guideCoverage = 0.88,
): CropRect {
  const w = Math.max(1, Math.round(sourceWidth));
  const h = Math.max(1, Math.round(sourceHeight));
  const coverage = Math.min(1, Math.max(0.5, guideCoverage));

  let sw = Math.round(w * coverage);
  let sh = Math.round(sw / targetAspect);

  if (sh > Math.round(h * coverage)) {
    sh = Math.round(h * coverage);
    sw = Math.round(sh * targetAspect);
  }

  sw = Math.min(w, Math.max(1, sw));
  sh = Math.min(h, Math.max(1, sh));

  return {
    sx: Math.max(0, Math.round((w - sw) / 2)),
    sy: Math.max(0, Math.round((h - sh) / 2)),
    sw,
    sh,
  };
}

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

/**
 * Applies fast, deterministic per-pixel image enhancement tailored for LJK sheets
 * (whitening paper backgrounds while darkening filled bubbles & handwriting ink).
 */
export function applyLjkPixelFilter(
  rgba: Uint8ClampedArray,
  filterId: LjkImageFilterId,
): Uint8ClampedArray {
  if (filterId === 'original') return rgba;

  if (filterId === 'bw_high_contrast') {
    for (let i = 0; i < rgba.length; i += 4) {
      const lum = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      // Stretch levels: <=45 -> 0, >=198 -> 255 with crisp midtone S-curve
      let t = (lum - 45) / (198 - 45);
      if (t < 0) t = 0;
      if (t > 1) t = 1;
      const curved = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const out = clampByte(curved * 255);
      rgba[i] = out;
      rgba[i + 1] = out;
      rgba[i + 2] = out;
    }
    return rgba;
  }

  if (filterId === 'ljk_scan') {
    for (let i = 0; i < rgba.length; i += 4) {
      // Lift white point cleanly while deepening dark graphite/pen ink
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      const scaleChannel = (val: number) => {
        const stretched = ((val - 28) * 255) / (224 - 28);
        return clampByte(stretched);
      };

      let nr = scaleChannel(r);
      let ng = scaleChannel(g);
      let nb = scaleChannel(b);

      // Push near-white paper pixels gently toward pure white to erase shadows
      if (lum > 188) {
        nr = clampByte(nr + (255 - nr) * 0.45);
        ng = clampByte(ng + (255 - ng) * 0.45);
        nb = clampByte(nb + (255 - nb) * 0.45);
      } else if (lum < 95) {
        // Deepen dark ink/bubbles
        nr = clampByte(nr * 0.72);
        ng = clampByte(ng * 0.72);
        nb = clampByte(nb * 0.72);
      }

      rgba[i] = nr;
      rgba[i + 1] = ng;
      rgba[i + 2] = nb;
    }
    return rgba;
  }

  // 'color_enhanced'
  for (let i = 0; i < rgba.length; i += 4) {
    const nr = clampByte(((rgba[i] - 16) * 255) / (238 - 16));
    const ng = clampByte(((rgba[i + 1] - 16) * 255) / (238 - 16));
    const nb = clampByte(((rgba[i + 2] - 16) * 255) / (238 - 16));
    rgba[i] = nr;
    rgba[i + 1] = ng;
    rgba[i + 2] = nb;
  }
  return rgba;
}

export async function processLjkImageDataUrl(
  rawDataUrl: string,
  options: {
    filterId: LjkImageFilterId;
    cropToLjkFrame?: boolean;
    guideCoverage?: number;
    rotationDeg?: number;
  },
): Promise<string> {
  if (typeof document === 'undefined') return rawDataUrl;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const crop = options.cropToLjkFrame
        ? computeLjkCropRect(
            img.width || 1,
            img.height || 1,
            1800 / 1260,
            options.guideCoverage ?? 0.88,
          )
        : { sx: 0, sy: 0, sw: img.width || 1, sh: img.height || 1 };

      const rot = (((options.rotationDeg ?? 0) % 360) + 360) % 360;
      const swapped = rot === 90 || rot === 270;

      const maxEdge = 1800;
      const scale = Math.min(1, maxEdge / Math.max(crop.sw, crop.sh));
      const drawW = Math.max(1, Math.round(crop.sw * scale));
      const drawH = Math.max(1, Math.round(crop.sh * scale));

      const canvas = document.createElement('canvas');
      canvas.width = swapped ? drawH : drawW;
      canvas.height = swapped ? drawW : drawH;

      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(rawDataUrl);
        return;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(
        img,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        -drawW / 2,
        -drawH / 2,
        drawW,
        drawH,
      );
      ctx.restore();

      if (options.filterId !== 'original') {
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        applyLjkPixelFilter(imageData.data, options.filterId);
        ctx.putImageData(imageData, 0, 0);
      }

      resolve(canvas.toDataURL('image/jpeg', 0.92));
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}
