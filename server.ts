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
  mimeType: string;
  pgOptionsCount?: number;
  studentName?: string;
  studentNis?: string;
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
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.XHIGH, timeoutMs: 32000 },
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.HIGH, timeoutMs: 26000 },
    { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.HIGH, timeoutMs: 24000 },
    { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 20000 },
  ];

  let essayResponse;
  let essayModelUsed: string | undefined;
  let lastErr: unknown;

  for (let i = 0; i < gradingModels.length; i++) {
    const cand = gradingModels[i];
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
      console.warn(
        `[ESSAY-AI] attempt=${i + 1} model=${cand.model} level=${cand.thinkingLevel} failed in ${Date.now() - t0}ms: ${msg}`,
      );
      const isTransient =
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('429') ||
        msg.includes('overloaded') ||
        msg.includes('ESSAY_TIMEOUT_');
      if (!isTransient && i === gradingModels.length - 1) {
        break;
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

  app.get('/api/health', (_req, res) => {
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
      const message = err instanceof Error ? err.message : 'Gagal menilai ulang jawaban essay.';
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

      const { imageBase64, mimeType, studentName, studentNis } = body;
      if (typeof imageBase64 !== 'string' || imageBase64.length < 32) {
        res.status(400).json({ error: 'Gambar LJK tidak ditemukan atau tidak valid.' });
        return;
      }

      if (typeof mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(mimeType)) {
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

      const ai = getGeminiClient();

      const pgInstructions = pgQuestions.length
        ? `Pilihan Ganda (PG) sebanyak ${pgQuestions.length} soal (nomor ${pgQuestions
            .map((q) => q.number)
            .join(', ')}), pilihan A sampai ${pgOptionsCount === 4 ? 'D' : 'E'} (pada lembar LJK tercetak dalam 4 kolom vertikal berlabel huruf kecil a–${pgOptionsCount === 4 ? 'd' : 'e'}, misal kolom 1: 1–13, kolom 2: 14–26, kolom 3: 27–39, kolom 4: 40–50). Deteksi bulatan yang dihitamkan/diisi penuh pada setiap nomor (abaikan bulatan yang dicoret/dihapus jika ada bulatan lain yang lebih gelap sebagai koreksi). Konversi huruf ke huruf kapital (A–${pgOptionsCount === 4 ? 'D' : 'E'}). Jika kosong atau ragu ganda, isi "" dan confidence "low".`
        : 'Tidak ada soal Pilihan Ganda.';

      const essayOcrInstructions = essayQuestions.length
        ? `Soal Essay sebanyak ${essayQuestions.length} nomor (nomor ${essayQuestions
            .map((e) => e.number)
            .join(', ')}), tertulis pada bagian "B. JAWABAN SOAL ESSAY" (kiri bawah dan area bergaris sisi kanan lembar LJK). Transkripsikan seluruh teks tulisan tangan/jawaban siswa per nomor sepersis mungkin dalam Bahasa Indonesia tanpa mengarang.`
        : 'Tidak ada soal Essay.';

      const promptText = `Anda adalah sistem OCR presisi tinggi untuk Lembar Jawaban Komputer (LJK) format 2 sisi lanskap (bagian kiri: kop sekolah, Nomor Peserta bulatan 0-9, Mata Pelajaran, Nama huruf cetak, Kelas/Tanggal, serta Bagian A Pilihan Ganda 4 kolom; bagian kiri-bawah & kanan: Bagian B Jawaban Soal Essay bergaris).
Referensi siswa yang dipilih di aplikasi: ${studentName || '-'} (NIS: ${studentNis || '-'}).

Aturan ketat anti-halusinasi:
- HANYA laporkan huruf jawaban PG dan teks essay yang benar-benar terlihat di dalam gambar/PDF LJK.
- JANGAN mengarang jawaban jika kolom pada gambar kosong atau tidak terbaca; isi answer="" (confidence="low") untuk PG kosong, dan transcribedText="" untuk Essay kosong.

Tugas Anda:
1. Baca nama siswa (kotak NAMA) dan Nomor Peserta / NIS (angka kotak maupun grid bulatan 0–9 pada NOMOR PESERTA) jika tertulis pada lembar jawaban (jika kosong isi "").
2. ${pgInstructions}
3. ${essayOcrInstructions}

Kembalikan HANYA JSON sesuai schema.`;

      const modelCandidates: Array<{
        model: string;
        thinkingLevel: ThinkingLevel;
        timeoutMs: number;
      }> = [
        { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 32000 },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 30000 },
        { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: 25000 },
      ];

      let response;
      let ocrModelUsed = 'gemini-3.1-flash-lite';
      let lastGenError: unknown;
      const attemptLogs: string[] = [];

      for (let attempt = 0; attempt < modelCandidates.length; attempt++) {
        const candidate = modelCandidates[attempt];
        const startedAt = Date.now();
        try {
          response = await Promise.race([
            ai.models.generateContent({
              model: candidate.model,
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType,
                      data: cleanBase64,
                    },
                  },
                  {
                    text: promptText,
                  },
                ],
              },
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
                          answer: {
                            type: Type.STRING,
                            description: 'Huruf A, B, C, D, E atau string kosong jika kosong.',
                          },
                          confidence: {
                            type: Type.STRING,
                            description: 'high, medium, atau low',
                          },
                        },
                        required: ['number', 'answer'],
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
          ocrModelUsed = candidate.model;
          lastGenError = undefined;
          console.log(`[OCR] model=${candidate.model} ok in ${Date.now() - startedAt}ms`);
          break;
        } catch (err: unknown) {
          lastGenError = err;
          const rawMsg = err instanceof Error ? err.message : String(err);
          const elapsed = Date.now() - startedAt;
          attemptLogs.push(`${candidate.model}(${elapsed}ms): ${rawMsg.slice(0, 160)}`);
          console.warn(
            `[OCR] attempt=${attempt + 1} model=${candidate.model} failed in ${elapsed}ms: ${rawMsg}`,
          );
          const isTransient =
            rawMsg.includes('503') ||
            rawMsg.includes('UNAVAILABLE') ||
            rawMsg.includes('429') ||
            rawMsg.includes('overloaded') ||
            rawMsg.includes('OCR_TIMEOUT_');
          const isLastAttempt = attempt === modelCandidates.length - 1;
          if (!isTransient || isLastAttempt) {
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
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      if (lastGenError || !response) {
        throw lastGenError ?? new Error('Gagal mendapatkan respon OCR.');
      }

      const rawJson = (response.text ?? '{}').trim();
      let parsed: {
        detectedSheetName?: string;
        detectedSheetNis?: string;
        pgAnswers?: Array<{ number: number; answer: string; confidence?: string }>;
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

      const detectedPGMap = new Map<
        number,
        { answer: string; confidence: 'high' | 'medium' | 'low' }
      >();
      for (const item of parsed.pgAnswers ?? []) {
        const conf =
          item.confidence === 'low' || item.confidence === 'medium' ? item.confidence : 'high';
        detectedPGMap.set(Number(item.number), {
          answer: normalizePGChoice(item.answer, pgOptionsCount),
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

      // Stage 2: Deep AI Conceptual & Keyword Essay Grading
      const { results: essayResults, essayModelUsed } = await evaluateEssaysWithDeepAI(
        ai,
        essayQuestions,
        transcribedEssayMap,
        parsed.detectedSheetName || studentName,
      );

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
      const message = err instanceof Error ? err.message : 'Terjadi kesalahan saat memindai LJK.';
      console.error('OCR grade error:', message);
      res.status(500).json({ error: message });
    }
  });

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
