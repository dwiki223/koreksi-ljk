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

interface PGQuestionInput {
  number: number;
  answer: string;
  weight: number;
}

interface EssayQuestionInput {
  number: number;
  prompt: string;
  rubric: string;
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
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

      const essayInstructions = essayQuestions.length
        ? `Soal Essay sebanyak ${essayQuestions.length} nomor (tertulis di bagian "B. JAWABAN SOAL ESSAY" di kiri bawah maupun area bergaris pada sisi kanan lembar LJK):\n` +
          essayQuestions
            .map(
              (eq) =>
                `- Essay No. ${eq.number} (Bobot Maksimal: ${eq.weight}):\n  Pertanyaan: ${eq.prompt || '-'}\n  Kunci/Rubrik Penilaian: ${eq.rubric || 'Nilai berdasarkan ketepatan konsep dan kelengkapan jawaban.'}`,
            )
            .join('\n')
        : 'Tidak ada soal Essay.';

      const promptText = `Anda adalah sistem OCR dan korektor ujian otomatis berpresisi tinggi untuk Lembar Jawaban Komputer (LJK) format 2 sisi lanskap (bagian kiri: kop sekolah, Nomor Peserta bulatan 0-9, Mata Pelajaran, Nama huruf cetak, Kelas/Tanggal, serta Bagian A Pilihan Ganda 4 kolom; bagian kiri-bawah & kanan: Bagian B Jawaban Soal Essay bergaris).
Referensi siswa yang dipilih di aplikasi: ${studentName || '-'} (NIS: ${studentNis || '-'}).

Aturan ketat anti-halusinasi:
- HANYA laporkan huruf jawaban PG dan teks essay yang benar-benar terlihat di dalam gambar/PDF LJK.
- JANGAN menyalin teks kunci/rubrik atau mengarang jawaban jika kolom pada gambar kosong atau tidak terbaca; isi answer="" (confidence="low") untuk PG kosong, dan transcribedText="" dengan suggestedScore=0 untuk Essay kosong.

Tugas Anda:
1. Baca nama siswa (kotak NAMA) dan Nomor Peserta / NIS (angka kotak maupun grid bulatan 0–9 pada NOMOR PESERTA) jika tertulis pada lembar jawaban (jika kosong isi "").
2. ${pgInstructions}
3. ${essayInstructions}
   Untuk setiap soal Essay: transkripsikan isi tulisan tangan/teks jawaban siswa pada lembar LJK secara persis dalam Bahasa Indonesia, lalu berikan nilai angka (suggestedScore) antara 0 hingga bobot maksimal soal tersebut secara objektif dan adil berdasarkan rubrik/kunci jawaban, disertai catatan evaluasi singkat (feedback) dalam Bahasa Indonesia.

Kembalikan HANYA JSON sesuai schema.`;

      const modelCandidates: Array<{
        model: string;
        thinkingLevel: ThinkingLevel;
        timeoutMs: number;
      }> = [
        { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 38000 },
        { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 30000 },
        { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: 30000 },
      ];

      let response;
      let usedModel = 'gemini-3.1-flash-lite';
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
                          suggestedScore: { type: Type.NUMBER },
                          feedback: { type: Type.STRING },
                        },
                        required: ['number', 'transcribedText', 'suggestedScore', 'feedback'],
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
          usedModel = candidate.model;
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
        essayAnswers?: Array<{
          number: number;
          transcribedText: string;
          suggestedScore: number;
          feedback: string;
        }>;
      };

      try {
        parsed = JSON.parse(rawJson);
      } catch {
        res.status(502).json({
          error: 'Respon OCR tidak dapat diproses menjadi JSON terstruktur.',
        });
        return;
      }

      const detectedPGMap = new Map<number, { answer: string; confidence: 'high' | 'medium' | 'low' }>();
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

      const detectedEssayMap = new Map<
        number,
        { transcribedText: string; suggestedScore: number; feedback: string }
      >();
      for (const item of parsed.essayAnswers ?? []) {
        detectedEssayMap.set(Number(item.number), {
          transcribedText: String(item.transcribedText ?? '').trim(),
          suggestedScore: Number(item.suggestedScore ?? 0),
          feedback: String(item.feedback ?? '').trim(),
        });
      }

      const essayResults = essayQuestions.map((eq) => {
        const found = detectedEssayMap.get(eq.number);
        const score = clampScore(found?.suggestedScore ?? 0, eq.weight);
        return {
          number: eq.number,
          transcribedText: found?.transcribedText || '(Tidak terbaca / kosong)',
          score,
          maxWeight: eq.weight,
          feedback: found?.feedback || 'Belum ada catatan evaluasi.',
        };
      });

      const pgScore = roundScore(pgResults.reduce((s, r) => s + r.score, 0));
      const essayScore = roundScore(essayResults.reduce((s, r) => s + r.score, 0));
      const maxTotalScore = roundScore(
        pgQuestions.reduce((s, q) => s + q.weight, 0) +
          essayQuestions.reduce((s, e) => s + e.weight, 0),
      );

      res.json({
        scannedAt: new Date().toISOString(),
        modelUsed: usedModel,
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
