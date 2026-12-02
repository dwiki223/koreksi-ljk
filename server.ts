import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const VALID_OPTIONS = new Set(['A', 'B', 'C', 'D', 'E']);

type EssayGradingMode = 'konsep' | 'kata_kunci' | 'kombinasi';

interface PGQuestionInput {
  number: number;
  answer: string;
  weight: number;
}

interface EssayQuestionInput {
  number: number;
  prompt: string;
  rubric: string;
  keywords?: string[];
  gradingMode?: EssayGradingMode;
  weight: number;
}

interface GradeRequestBody {
  imageBase64: string;
  pgCropBase64?: string;
  mimeType: string;
  pgOptionsCount?: number;
  studentName?: string;
  studentNis?: string;
  deferEssayAI?: boolean;
  pgQuestions?: PGQuestionInput[];
  essayQuestions?: EssayQuestionInput[];
}

interface RegradeEssayBody {
  studentName?: string;
  essayAnswers: Array<{
    number: number;
    transcribedText: string;
  }>;
  essayQuestions: EssayQuestionInput[];
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizePGChoice(raw: string, allowedCount: number): string {
  const cleaned = String(raw ?? '').trim().toUpperCase();
  if (!VALID_OPTIONS.has(cleaned)) return '';
  if (allowedCount === 4 && cleaned === 'E') return '';
  return cleaned;
}

function clampScore(value: number, maxWeight: number): number {
  const safeMax = Math.max(0, Number(maxWeight) || 0);
  const safeVal = Number.isFinite(value) ? value : 0;
  return roundScore(Math.min(safeMax, Math.max(0, safeVal)));
}

function normalizeMode(raw?: string): EssayGradingMode {
  if (raw === 'kata_kunci' || raw === 'konsep' || raw === 'kombinasi') return raw;
  return 'kombinasi';
}

function formatServerErrorMessage(err: unknown, fallback: string): string {
  const unwrap = (val: unknown, depth = 0): string => {
    if (depth > 4 || val == null) return '';
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed || trimmed === '[object Object]' || trimmed === 'Error: [object Object]') {
        return '';
      }
      const jsonIdx = trimmed.indexOf('{');
      if (jsonIdx >= 0 && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed.slice(jsonIdx)) as unknown;
          const nested = unwrap(parsed, depth + 1);
          if (nested) return nested;
        } catch {
          // ignore
        }
      }
      return trimmed;
    }
    if (val instanceof Error) {
      return unwrap(val.message, depth + 1) || unwrap((val as Error & { cause?: unknown }).cause, depth + 1);
    }
    if (typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      for (const k of ['error', 'message', 'detail', 'statusText']) {
        const hit = unwrap(obj[k], depth + 1);
        if (hit) return hit;
      }
      try {
        const json = JSON.stringify(obj);
        if (json && json !== '{}') return json.slice(0, 260);
      } catch {
        return '';
      }
    }
    return '';
  };

  const msg = unwrap(err);
  if (!msg) return fallback;
  if (msg.toLowerCase().includes('unable to process input image')) {
    return 'Format atau ukuran foto LJK tidak dapat dibaca AI. Pastikan foto berformat JPG/PNG/WebP/PDF yang jelas dan tidak rusak.';
  }
  if (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('exceeded your current quota') ||
    msg.includes('GenerateRequestsPerDay')
  ) {
    return 'Kuota gratis harian Gemini AI untuk API key ini sudah habis sementara (batas Free Tier tercapai). Pilih API key berbayar di panel Settings > Secrets untuk menambah kuota, atau coba pindai kembali setelah kuota direset.';
  }
  return msg;
}

const modelCooldownUntil = new Map<string, number>();
let lastSeenApiKey = '';

function syncApiKeyCooldownCache(apiKey: string): void {
  if (apiKey !== lastSeenApiKey) {
    lastSeenApiKey = apiKey;
    modelCooldownUntil.clear();
  }
}

function isModelInCooldown(model: string): boolean {
  const until = modelCooldownUntil.get(model) ?? 0;
  return Date.now() < until;
}

function isQuotaExhaustedError(rawMsg: string): boolean {
  return (
    rawMsg.includes('RESOURCE_EXHAUSTED') ||
    rawMsg.includes('429') ||
    rawMsg.includes('GenerateRequestsPerDay') ||
    rawMsg.includes('exceeded your current quota')
  );
}

function parseQuotaRetryMs(rawMsg: string): number {
  const match = rawMsg.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
  if (match && match[1]) {
    const sec = Number(match[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(30 * 60 * 1000, Math.max(60 * 1000, sec * 1000));
    }
  }
  return 15 * 60 * 1000;
}

function evaluateKeywordsMatch(
  text: string,
  keywords: string[],
): { matched: string[]; missing: string[]; ratio: number } {
  const cleanKeywords = keywords.map((k) => k.trim()).filter(Boolean);
  if (cleanKeywords.length === 0) return { matched: [], missing: [], ratio: 0 };

  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[.,;:!?()"'[\]{}]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normText = ` ${norm(text)} `;
  const compactText = norm(text).replace(/\s+/g, '');
  const matched: string[] = [];
  const missing: string[] = [];

  for (const kw of cleanKeywords) {
    const nKw = norm(kw);
    if (!nKw) continue;
    const cKw = nKw.replace(/\s+/g, '');
    const hit =
      normText.includes(` ${nKw} `) ||
      normText.includes(nKw) ||
      (cKw.length >= 3 && compactText.includes(cKw));
    if (hit) matched.push(kw);
    else missing.push(kw);
  }
  return {
    matched,
    missing,
    ratio: cleanKeywords.length > 0 ? matched.length / cleanKeywords.length : 0,
  };
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi pada server.');
  }
  syncApiKeyCooldownCache(apiKey);
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function evaluateEssaysWithDeepAI(
  ai: GoogleGenAI,
  essayQuestions: EssayQuestionInput[],
  transcribedMap: Map<number, string>,
  studentName?: string,
) {
  if (essayQuestions.length === 0) {
    return {
      results: [] as Array<{
        number: number;
        transcribedText: string;
        score: number;
        maxWeight: number;
        feedback: string;
        gradingMode: EssayGradingMode;
        matchedKeywords: string[];
        missingKeywords: string[];
        conceptScoreNote: string;
      }>,
      essayModelUsed: undefined as string | undefined,
    };
  }

  const questionEntries = essayQuestions.map((eq) => {
    const text = (transcribedMap.get(eq.number) || '').trim();
    const mode = normalizeMode(eq.gradingMode);
    const keywords = Array.isArray(eq.keywords)
      ? eq.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 20)
      : [];
    const kwCheck = evaluateKeywordsMatch(text, keywords);
    return { eq, text, mode, keywords, kwCheck };
  });

  const nonEmptyEntries = questionEntries.filter(
    (item) => item.text && item.text !== '(Tidak terbaca / kosong)',
  );

  // Skip AI call when all essay answers are empty
  if (nonEmptyEntries.length === 0) {
    return {
      results: questionEntries.map(({ eq, mode, keywords }) => ({
        number: eq.number,
        transcribedText: '(Tidak terbaca / kosong)',
        score: 0,
        maxWeight: eq.weight,
        feedback: 'Jawaban siswa kosong atau tidak terbaca pada area essay.',
        gradingMode: mode,
        matchedKeywords: [],
        missingKeywords: keywords,
        conceptScoreNote: 'Tidak ada jawaban tertulis.',
      })),
      essayModelUsed: undefined,
    };
  }

  const essayPrompt = `Anda adalah Guru & Asesor Akademik Senior dengan keahlian evaluasi rubrik konseptual mendalam dalam Bahasa Indonesia.
Siswa: ${studentName || '-'}

Tugas Anda adalah menilai jawaban essay hasil transkripsi OCR untuk setiap soal berikut secara objektif, adil, dan teliti berdasarkan mode penilaian masing-masing:
- Mode "konsep": Nilai sepenuhnya berdasarkan pemahaman konsep ilmiah/akademik yang benar dan kelengkapan penjelasan terhadap Pertanyaan & Kunci Konsep/Rubrik, meskipun siswa menggunakan kalimat atau parafrase sendiri.
- Mode "kata_kunci": Nilai secara ketat berdasarkan ketepatan dan kelengkapan Kata Kunci Wajib yang tertulis pada jawaban (termasuk variasi morfologi wajar / salah eja minor OCR).
- Mode "kombinasi": Nilai gabungan seimbang antara kedalaman pemahaman konsep (60%) dan kelengkapan kata kunci wajib (40%).

Daftar Soal & Jawaban Siswa:
${nonEmptyEntries
  .map(
    ({ eq, text, mode, keywords, kwCheck }) => `
[Soal Essay No. ${eq.number}]
- Mode Penilaian: ${mode}
- Bobot Maksimal: ${eq.weight}
- Pertanyaan: ${eq.prompt || '-'}
- Kunci Konsep & Rubrik: ${eq.rubric || 'Nilai ketepatan konsep dan kelengkapan argumen.'}
- Kata Kunci Wajib: ${keywords.length ? keywords.join(', ') : '(Tidak ada daftar kata kunci)'}
- Deteksi Awal Kata Kunci: Terpenuhi [${kwCheck.matched.join(', ') || '-'}], Belum Terlihat [${kwCheck.missing.join(', ') || '-'}]
- Jawaban Siswa (Transkripsi OCR): """${text}"""`,
  )
  .join('\n')}

Kembalikan HANYA JSON sesuai schema:
- score: angka 0..bobot maksimal
- matchedKeywords: daftar kata kunci dari daftar Kata Kunci Wajib yang maknanya/istilahnya benar-benar hadir di jawaban siswa
- missingKeywords: kata kunci wajib yang belum muncul di jawaban siswa
- conceptScoreNote: ringkasan singkat (1 kalimat) ketepatan konsep siswa
- feedback: catatan evaluasi konstruktif dalam Bahasa Indonesia yang menjelaskan alasan skor.`;

  const gradingModels: Array<{
    model: string;
    thinkingLevel: ThinkingLevel;
    timeoutMs: number;
  }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.HIGH, timeoutMs: 18000 },
    { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.HIGH, timeoutMs: 16000 },
    { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 14000 },
  ];

  const availableGradingModels = gradingModels.filter((c) => !isModelInCooldown(c.model));
  const activeGradingModels =
    availableGradingModels.length > 0
      ? availableGradingModels
      : [gradingModels[gradingModels.length - 1]];

  let essayResponse;
  let essayModelUsed: string | undefined;
  let lastErr: unknown;
  const skippedExhaustedModels = new Set<string>();

  for (let i = 0; i < activeGradingModels.length; i++) {
    const cand = activeGradingModels[i];
    if (skippedExhaustedModels.has(cand.model)) continue;

    const t0 = Date.now();
    try {
      essayResponse = await Promise.race([
        ai.models.generateContent({
          model: cand.model,
          contents: essayPrompt,
          config: {
            thinkingConfig: { thinkingLevel: cand.thinkingLevel },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                evaluations: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      number: { type: Type.INTEGER },
                      score: { type: Type.NUMBER },
                      matchedKeywords: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      missingKeywords: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      conceptScoreNote: { type: Type.STRING },
                      feedback: { type: Type.STRING },
                    },
                    required: ['number', 'score', 'conceptScoreNote', 'feedback'],
                  },
                },
              },
              required: ['evaluations'],
            },
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`ESSAY_TIMEOUT_${cand.timeoutMs}`)), cand.timeoutMs),
        ),
      ]);
      essayModelUsed = `${cand.model} (${cand.thinkingLevel})`;
      lastErr = undefined;
      console.log(`[ESSAY-AI] model=${cand.model} level=${cand.thinkingLevel} ok in ${Date.now() - t0}ms`);
      break;
    } catch (err: unknown) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isQuotaExhaustedError(msg)) {
        skippedExhaustedModels.add(cand.model);
        modelCooldownUntil.set(cand.model, Date.now() + parseQuotaRetryMs(msg));
        console.log(`[ESSAY-AI] quota exceeded on ${cand.model}; trying fallback model`);
        continue;
      }
      const isTimeout = msg.includes('ESSAY_TIMEOUT_');
      if (isTimeout) {
        skippedExhaustedModels.add(cand.model);
      }
      const isTransient =
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('overloaded') ||
        isTimeout;
      if (!isTransient) {
        console.warn(`[ESSAY-AI] model=${cand.model} failed: ${formatServerErrorMessage(err, 'Unknown error')}`);
        if (i === activeGradingModels.length - 1) break;
      }
    }
  }

  type EvalItem = {
    number: number;
    score: number;
    matchedKeywords?: string[];
    missingKeywords?: string[];
    conceptScoreNote?: string;
    feedback: string;
  };
  const evalMap = new Map<number, EvalItem>();

  if (essayResponse && !lastErr) {
    try {
      const parsed = JSON.parse((essayResponse.text ?? '{}').trim()) as {
        evaluations?: EvalItem[];
      };
      for (const ev of parsed.evaluations ?? []) {
        evalMap.set(Number(ev.number), ev);
      }
    } catch {
      // fall through cleanly to deterministic keyword fallback if JSON parse fails
    }
  }

  const results = questionEntries.map(({ eq, text, mode, keywords, kwCheck }) => {
    if (!text || text === '(Tidak terbaca / kosong)') {
      return {
        number: eq.number,
        transcribedText: '(Tidak terbaca / kosong)',
        score: 0,
        maxWeight: eq.weight,
        feedback: 'Jawaban siswa kosong atau tidak terbaca pada area essay.',
        gradingMode: mode,
        matchedKeywords: [] as string[],
        missingKeywords: keywords,
        conceptScoreNote: 'Tidak ada jawaban tertulis.',
      };
    }

    const aiEval = evalMap.get(eq.number);
    const mergedMatched =
      aiEval?.matchedKeywords && aiEval.matchedKeywords.length > 0
        ? aiEval.matchedKeywords
        : kwCheck.matched;
    const mergedMissing =
      aiEval?.missingKeywords !== undefined
        ? aiEval.missingKeywords
        : kwCheck.missing;

    let finalScore: number;
    if (mode === 'kata_kunci' && keywords.length > 0) {
      const keywordRatio = Math.min(1, mergedMatched.length / keywords.length);
      const kwScore = roundScore(keywordRatio * eq.weight);
      // In pure keyword mode, anchor strictly to keyword match coverage
      finalScore = clampScore(kwScore, eq.weight);
    } else if (aiEval) {
      finalScore = clampScore(aiEval.score, eq.weight);
    } else if (keywords.length > 0) {
      finalScore = clampScore(roundScore(kwCheck.ratio * eq.weight), eq.weight);
    } else {
      finalScore = 0;
    }

    return {
      number: eq.number,
      transcribedText: text,
      score: finalScore,
      maxWeight: eq.weight,
      feedback:
        aiEval?.feedback?.trim() ||
        (keywords.length > 0
          ? `Kata kunci terpenuhi: ${mergedMatched.length}/${keywords.length}.`
          : 'Penilaian essay selesai.'),
      gradingMode: mode,
      matchedKeywords: mergedMatched,
      missingKeywords: mergedMissing,
      conceptScoreNote:
        aiEval?.conceptScoreNote?.trim() ||
        (mode === 'kata_kunci'
          ? `Pencocokan kata kunci: ${mergedMatched.length}/${keywords.length} istilah.`
          : 'Evaluasi konsep sesuai rubrik.'),
    };
  });

  return { results, essayModelUsed };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  app.options('/api/*', (_req, res) => {
    res.sendStatus(204);
  });

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  app.post('/api/essay/grade', async (req, res) => {
    try {
      const body = req.body as RegradeEssayBody | undefined;
      if (!body || !Array.isArray(body.essayQuestions) || !Array.isArray(body.essayAnswers)) {
        res.status(400).json({ error: 'Payload penilaian essay tidak valid.' });
        return;
      }

      const essayQuestions: EssayQuestionInput[] = body.essayQuestions
        .slice(0, 30)
        .map((q, idx) => ({
          number: Number(q.number) || idx + 1,
          prompt: String(q.prompt ?? '').slice(0, 1000),
          rubric: String(q.rubric ?? '').slice(0, 2000),
          keywords: Array.isArray(q.keywords)
            ? q.keywords.slice(0, 20).map((k) => String(k).trim()).filter(Boolean)
            : [],
          gradingMode: normalizeMode(q.gradingMode),
          weight: Math.max(0, Number(q.weight) || 0),
        }));

      const transcribedMap = new Map<number, string>();
      for (const ans of body.essayAnswers) {
        transcribedMap.set(Number(ans.number), String(ans.transcribedText ?? '').trim());
      }

      const ai = getGeminiClient();
      const { results, essayModelUsed } = await evaluateEssaysWithDeepAI(
        ai,
        essayQuestions,
        transcribedMap,
        body.studentName,
      );

      res.json({
        essayResults: results,
        essayScore: roundScore(results.reduce((s, r) => s + r.score, 0)),
        essayModelUsed,
      });
    } catch (err: unknown) {
      const message = formatServerErrorMessage(err, 'Gagal menilai ulang jawaban essay.');
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/ocr/grade', async (req, res) => {
    try {
      const body = req.body as GradeRequestBody | undefined;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Payload permintaan tidak valid.' });
        return;
      }

      const { imageBase64, pgCropBase64, mimeType, studentName, studentNis, deferEssayAI } = body;
      if (typeof imageBase64 !== 'string' || imageBase64.length < 32) {
        res.status(400).json({ error: 'Gambar LJK tidak ditemukan atau tidak valid.' });
        return;
      }

      const dataUrlPrefixMatch = imageBase64.match(/^data:([^;]+);base64,/i);
      const effectiveMimeType =
        dataUrlPrefixMatch && ALLOWED_MIME_TYPES.has(dataUrlPrefixMatch[1].toLowerCase())
          ? dataUrlPrefixMatch[1].toLowerCase()
          : mimeType;

      if (typeof effectiveMimeType !== 'string' || !ALLOWED_MIME_TYPES.has(effectiveMimeType)) {
        res.status(400).json({ error: 'Format berkas harus JPG, PNG, WebP, atau PDF.' });
        return;
      }

      const pgOptionsCount = body.pgOptionsCount === 4 ? 4 : 5;
      const pgQuestions: PGQuestionInput[] = Array.isArray(body.pgQuestions)
        ? body.pgQuestions.slice(0, 100).map((q, idx) => ({
            number: Number(q.number) || idx + 1,
            answer: normalizePGChoice(q.answer, pgOptionsCount) || 'A',
            weight: Math.max(0, Number(q.weight) || 0),
          }))
        : [];

      const essayQuestions: EssayQuestionInput[] = Array.isArray(body.essayQuestions)
        ? body.essayQuestions.slice(0, 30).map((q, idx) => ({
            number: Number(q.number) || idx + 1,
            prompt: String(q.prompt ?? '').slice(0, 1000),
            rubric: String(q.rubric ?? '').slice(0, 2000),
            keywords: Array.isArray(q.keywords)
              ? q.keywords.slice(0, 20).map((k) => String(k).trim()).filter(Boolean)
              : [],
            gradingMode: normalizeMode(q.gradingMode),
            weight: Math.max(0, Number(q.weight) || 0),
          }))
        : [];

      if (pgQuestions.length === 0 && essayQuestions.length === 0) {
        res.status(400).json({ error: 'Konfigurasi kunci jawaban PG atau Essay belum diisi.' });
        return;
      }

      const cleanBase64 = imageBase64.includes(',')
        ? imageBase64.split(',')[1]
        : imageBase64;
      const cleanPgCropBase64 =
        typeof pgCropBase64 === 'string' && pgCropBase64.length > 64
          ? pgCropBase64.includes(',')
            ? pgCropBase64.split(',')[1]
            : pgCropBase64
          : null;

      const ai = getGeminiClient();

      const maxOptLetter = pgOptionsCount === 4 ? 'D' : 'E';
      const pgInstructions = pgQuestions.length
        ? `Pilihan Ganda (PG) pada bagian "A. JAWABAN SOAL PILIHAN GANDA" untuk nomor: ${pgQuestions
            .map((q) => q.number)
            .join(', ')}.
Aturan pembacaan bulatan PG yang SANGAT PENTING:
- ABAIKAN bulatan kecil pada "Contoh:" di dalam kotak PETUNJUK UMUM.
- Pada LJK format 4 kolom (kolom 1 biasanya 1–13, kolom 2: 14–26, kolom 3: 27–39, kolom 4: 40–50), baca baris demi baris dengan teliti sesuai nomor urutnya.
- Setiap nomor soal memiliki tepat ${pgOptionsCount} bulatan dari KIRI ke KANAN: posisi ke-1 = A (a), posisi ke-2 = B (b), posisi ke-3 = C (c), posisi ke-4 = D (d)${pgOptionsCount === 5 ? ', posisi ke-5 = E (e)' : ''}.
- Bulatan yang dipilih siswa terisi/dihitamkan/dicontreng gelap sehingga huruf di dalamnya tertutup atau gelap, sedangkan bulatan lain tetap kosong terang dengan garis luar hijau/abu dan huruf kecil terlihat jelas.
- Hitung posisi bulatan gelap dari kiri (filledBubbleIndex = 1..${pgOptionsCount}, atau 0 jika benar-benar kosong) lalu tentukan huruf kapitalnya ("A"–"${maxOptLetter}").`
        : 'Tidak ada soal Pilihan Ganda.';

      const essayOcrInstructions = essayQuestions.length
        ? `Soal Essay sebanyak ${essayQuestions.length} nomor (nomor ${essayQuestions
            .map((e) => e.number)
            .join(', ')}), tertulis pada bagian "B. JAWABAN SOAL ESSAY" (sisi kiri bawah dan area bergaris sisi kanan lembar LJK). Transkripsikan seluruh teks tulisan tangan/jawaban siswa per nomor sepersis mungkin dalam Bahasa Indonesia tanpa mengarang.`
        : 'Tidak ada soal Essay.';

      const dualImageNote = cleanPgCropBase64
        ? 'Anda diberikan 2 gambar: Gambar 1 adalah lembar LJK utuh; Gambar 2 adalah PERBESARAN detail bagian Pilihan Ganda (A. JAWABAN SOAL PILIHAN GANDA). Gunakan Gambar 2 yang beresolusi lebih besar untuk memverifikasi setiap bulatan PG dengan akurasi maksimal, dan Gambar 1 untuk Nama, NIS, serta jawaban Essay.'
        : 'Anda diberikan 1 gambar/PDF lembar LJK utuh.';

      const promptText = `Anda adalah mesin OMR (Optical Mark Recognition) & OCR presisi tinggi untuk Lembar Jawaban Komputer (LJK).
${dualImageNote}
Referensi siswa terpilih: ${studentName || '-'} (NIS: ${studentNis || '-'}).

Aturan ketat anti-halusinasi:
- HANYA laporkan bulatan PG yang benar-benar terisi/dihitamkan dan teks essay yang benar-benar tertulis pada lembar jawaban.
- JANGAN menukar huruf A/B/C/D${pgOptionsCount === 5 ? '/E' : ''} — selalu pastikan lewat posisi ke-1..ke-${pgOptionsCount} dari kiri tepat di sebelah nomor soal.
- Jika kosong pada nomor tertentu, isi filledBubbleIndex=0, answer="", confidence="low".

Tugas Anda:
1. Baca nama siswa (NAMA) dan Nomor Peserta / NIS jika tertera (kosongkan "" jika tidak tertulis).
2. ${pgInstructions}
3. ${essayOcrInstructions}

Kembalikan HANYA JSON sesuai schema.`;

      const modelCandidates: Array<{
        model: string;
        thinkingLevel: ThinkingLevel;
        timeoutMs: number;
      }> = [
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.MEDIUM, timeoutMs: 18000 },
        { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.HIGH, timeoutMs: 18000 },
        { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 15000 },
      ];

      const requestParts: Array<
        { inlineData: { mimeType: string; data: string } } | { text: string }
      > = [
        {
          inlineData: {
            mimeType: effectiveMimeType,
            data: cleanBase64,
          },
        },
      ];
      if (cleanPgCropBase64) {
        requestParts.push({
          inlineData: {
            mimeType: 'image/jpeg',
            data: cleanPgCropBase64,
          },
        });
      }
      requestParts.push({ text: promptText });

      const availableOcrModels = modelCandidates.filter((c) => !isModelInCooldown(c.model));
      const activeOcrModels =
        availableOcrModels.length > 0
          ? availableOcrModels
          : [modelCandidates[modelCandidates.length - 1]];

      let response;
      let ocrModelUsed = activeOcrModels[0]?.model || 'gemini-4-hydrogen';
      let lastGenError: unknown;
      let sawQuotaExhausted = false;
      const attemptLogs: string[] = [];
      const skippedExhaustedOcrModels = new Set<string>();

      for (let attempt = 0; attempt < activeOcrModels.length; attempt++) {
        const candidate = activeOcrModels[attempt];
        if (skippedExhaustedOcrModels.has(candidate.model)) {
          continue;
        }
        const startedAt = Date.now();
        try {
          response = await Promise.race([
            ai.models.generateContent({
              model: candidate.model,
              contents: { parts: requestParts },
              config: {
                thinkingConfig: { thinkingLevel: candidate.thinkingLevel },
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    detectedSheetName: {
                      type: Type.STRING,
                      description: 'Nama siswa yang terbaca pada header lembar jawaban.',
                    },
                    detectedSheetNis: {
                      type: Type.STRING,
                      description: 'NIS atau nomor peserta yang terbaca pada lembar jawaban.',
                    },
                    pgAnswers: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          number: { type: Type.INTEGER },
                          filledBubbleIndex: {
                            type: Type.INTEGER,
                            description: 'Posisi bulatan yang dihitamkan dari kiri: 1=A, 2=B, 3=C, 4=D, 5=E, 0=kosong.',
                          },
                          answer: {
                            type: Type.STRING,
                            description: 'Huruf A, B, C, D, E atau string kosong jika kosong.',
                          },
                          confidence: {
                            type: Type.STRING,
                            description: 'high, medium, atau low',
                          },
                        },
                        required: ['number', 'filledBubbleIndex', 'answer'],
                      },
                    },
                    essayAnswers: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          number: { type: Type.INTEGER },
                          transcribedText: { type: Type.STRING },
                        },
                        required: ['number', 'transcribedText'],
                      },
                    },
                  },
                  required: ['pgAnswers', 'essayAnswers'],
                },
              },
            }),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error(`OCR_TIMEOUT_${candidate.timeoutMs}`)),
                candidate.timeoutMs,
              ),
            ),
          ]);
          ocrModelUsed = `${candidate.model} (${candidate.thinkingLevel})`;
          lastGenError = undefined;
          console.log(`[OCR] model=${candidate.model} level=${candidate.thinkingLevel} ok in ${Date.now() - startedAt}ms`);
          break;
        } catch (err: unknown) {
          lastGenError = err;
          const rawMsg = err instanceof Error ? err.message : String(err);
          const elapsed = Date.now() - startedAt;
          attemptLogs.push(`${candidate.model}(${elapsed}ms): ${formatServerErrorMessage(err, rawMsg).slice(0, 140)}`);

          const isQuota = isQuotaExhaustedError(rawMsg);
          if (isQuota) {
            sawQuotaExhausted = true;
            skippedExhaustedOcrModels.add(candidate.model);
            modelCooldownUntil.set(candidate.model, Date.now() + parseQuotaRetryMs(rawMsg));
          }

          const hasAnotherDifferentModel = activeOcrModels
            .slice(attempt + 1)
            .some((next) => !skippedExhaustedOcrModels.has(next.model));

          if (isQuota && hasAnotherDifferentModel) {
            console.log(`[OCR] quota exceeded on ${candidate.model}; falling back to next model`);
            continue;
          }

          const isTimeout = rawMsg.includes('OCR_TIMEOUT_');
          if (isTimeout) {
            skippedExhaustedOcrModels.add(candidate.model);
          }

          const isTransient =
            rawMsg.includes('503') ||
            rawMsg.includes('UNAVAILABLE') ||
            rawMsg.includes('overloaded') ||
            isTimeout;

          const hasRemainingAttempt =
            attempt < activeOcrModels.length - 1 &&
            activeOcrModels.slice(attempt + 1).some((n) => !skippedExhaustedOcrModels.has(n.model));

          if ((!isTransient && !isQuota) || !hasRemainingAttempt) {
            if (isQuota || sawQuotaExhausted) {
              res.status(429).json({
                error:
                  'Kuota gratis harian Gemini AI untuk API key ini sudah habis sementara (batas Free Tier tercapai). Pilih API key berbayar di panel Settings > Secrets untuk kuota lebih besar, atau coba pindai lagi nanti setelah kuota direset.',
                details: attemptLogs,
              });
              return;
            }
            if (isTransient) {
              res.status(503).json({
                error:
                  'Layanan AI OCR sedang padat sementara. Silakan klik "Scan & Koreksi OCR" sekali lagi dalam beberapa detik.',
                details: attemptLogs,
              });
              return;
            }
            throw err;
          }

          console.log(`[OCR] retrying fallback after ${candidate.model} (${elapsed}ms)`);
          await new Promise((r) => setTimeout(r, 350));
        }
      }
      if (lastGenError || !response) {
        if (sawQuotaExhausted) {
          res.status(429).json({
            error:
              'Kuota gratis harian Gemini AI untuk API key ini sudah habis sementara (batas Free Tier tercapai). Pilih API key berbayar di panel Settings > Secrets untuk kuota lebih besar, atau coba pindai lagi nanti setelah kuota direset.',
            details: attemptLogs,
          });
          return;
        }
        throw lastGenError ?? new Error('Gagal mendapatkan respon OCR.');
      }

      const rawJson = (response.text ?? '{}').trim();
      let parsed: {
        detectedSheetName?: string;
        detectedSheetNis?: string;
        pgAnswers?: Array<{
          number: number;
          filledBubbleIndex?: number;
          answer: string;
          confidence?: string;
        }>;
        essayAnswers?: Array<{ number: number; transcribedText: string }>;
      };

      try {
        parsed = JSON.parse(rawJson);
      } catch {
        res.status(502).json({
          error: 'Respon OCR tidak dapat diproses menjadi JSON terstruktur.',
        });
        return;
      }

      const indexToLetter = ['', 'A', 'B', 'C', 'D', 'E'];
      const detectedPGMap = new Map<
        number,
        { answer: string; confidence: 'high' | 'medium' | 'low' }
      >();
      for (const item of parsed.pgAnswers ?? []) {
        const conf =
          item.confidence === 'low' || item.confidence === 'medium' ? item.confidence : 'high';
        const byLetter = normalizePGChoice(item.answer, pgOptionsCount);
        const idxNum = Number(item.filledBubbleIndex);
        const byIdx =
          Number.isInteger(idxNum) && idxNum >= 1 && idxNum <= pgOptionsCount
            ? indexToLetter[idxNum]
            : '';
        // Prefer positional bubble index when both are valid or when letter is missing
        const resolvedAnswer = byIdx || byLetter;
        detectedPGMap.set(Number(item.number), {
          answer: resolvedAnswer,
          confidence: conf,
        });
      }

      const pgResults = pgQuestions.map((key) => {
        const found = detectedPGMap.get(key.number);
        const detectedAnswer = found?.answer ?? '';
        const isCorrect = detectedAnswer !== '' && detectedAnswer === key.answer;
        const score = isCorrect ? roundScore(key.weight) : 0;
        return {
          number: key.number,
          detectedAnswer,
          correctAnswer: key.answer,
          isCorrect,
          score,
          maxWeight: key.weight,
          confidence: found?.confidence ?? 'low',
        };
      });

      const transcribedEssayMap = new Map<number, string>();
      for (const item of parsed.essayAnswers ?? []) {
        transcribedEssayMap.set(Number(item.number), String(item.transcribedText ?? '').trim());
      }

      let essayResults;
      let essayModelUsed: string | undefined;

      if (deferEssayAI) {
        // Return fast OCR + deterministic keyword pre-score so client can immediately follow up with /api/essay/grade
        essayResults = essayQuestions.map((eq) => {
          const text = (transcribedEssayMap.get(eq.number) || '').trim();
          const mode = normalizeMode(eq.gradingMode);
          const keywords = Array.isArray(eq.keywords)
            ? eq.keywords.map((k) => String(k).trim()).filter(Boolean)
            : [];
          const kwCheck = evaluateKeywordsMatch(text, keywords);
          const isEmpty = !text || text === '(Tidak terbaca / kosong)';
          const initialScore = isEmpty
            ? 0
            : keywords.length > 0
              ? clampScore(roundScore(kwCheck.ratio * eq.weight), eq.weight)
              : 0;
          return {
            number: eq.number,
            transcribedText: isEmpty ? '(Tidak terbaca / kosong)' : text,
            score: initialScore,
            maxWeight: eq.weight,
            feedback: isEmpty
              ? 'Jawaban siswa kosong atau tidak terbaca pada area essay.'
              : 'Transkripsi OCR selesai — menunggu evaluasi konsep AI.',
            gradingMode: mode,
            matchedKeywords: isEmpty ? [] : kwCheck.matched,
            missingKeywords: isEmpty ? keywords : kwCheck.missing,
            conceptScoreNote: isEmpty ? 'Tidak ada jawaban tertulis.' : 'Sedang mengevaluasi konsep...',
          };
        });
      } else {
        const evalOut = await evaluateEssaysWithDeepAI(
          ai,
          essayQuestions,
          transcribedEssayMap,
          parsed.detectedSheetName || studentName,
        );
        essayResults = evalOut.results;
        essayModelUsed = evalOut.essayModelUsed;
      }

      const pgScore = roundScore(pgResults.reduce((s, r) => s + r.score, 0));
      const essayScore = roundScore(essayResults.reduce((s, r) => s + r.score, 0));
      const maxTotalScore = roundScore(
        pgQuestions.reduce((s, q) => s + q.weight, 0) +
          essayQuestions.reduce((s, e) => s + e.weight, 0),
      );

      res.json({
        scannedAt: new Date().toISOString(),
        modelUsed: essayModelUsed ? `${ocrModelUsed} + ${essayModelUsed}` : ocrModelUsed,
        detectedSheetName: parsed.detectedSheetName || '',
        detectedSheetNis: parsed.detectedSheetNis || '',
        pgResults,
        essayResults,
        pgScore,
        essayScore,
        totalScore: roundScore(pgScore + essayScore),
        maxTotalScore,
      });
    } catch (err: unknown) {
      const message = formatServerErrorMessage(err, 'Terjadi kesalahan saat memindai LJK.');
      console.error('OCR grade error:', message);
      res.status(500).json({ error: message });
    }
  });

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  });

  // Ensure JSON parse / payload-too-large / API errors always return JSON instead of HTML
  app.use(
    (
      err: { status?: number; type?: string; message?: unknown },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const status = err.status || (err.type === 'entity.too.large' ? 413 : 500);
      const message =
        err.type === 'entity.too.large'
          ? 'Ukuran foto/PDF LJK terlalu besar untuk diproses. Kompres atau ambil ulang foto.'
          : formatServerErrorMessage(err.message ?? err, 'Terjadi kesalahan pada server.');
      res.status(status).json({ error: message });
    },
  );

  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build belum tersedia.');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`LJKScan server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
