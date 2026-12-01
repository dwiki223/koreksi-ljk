import type {
  EssayQuestionKey,
  EssayResultItem,
  ExamConfig,
  PGOption,
  PGQuestionKey,
  PGResultItem,
  StudentRecord,
  StudentScanResult,
} from '../types';

const VALID_PG_OPTIONS = new Set<PGOption>(['A', 'B', 'C', 'D', 'E']);

export function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeMaxScore(config: ExamConfig): {
  pgMax: number;
  essayMax: number;
  totalMax: number;
} {
  const pgMax = roundScore(
    config.pgQuestions.reduce((sum, q) => sum + Math.max(0, Number(q.weight) || 0), 0),
  );
  const essayMax = roundScore(
    config.essayQuestions.reduce((sum, q) => sum + Math.max(0, Number(q.weight) || 0), 0),
  );
  return {
    pgMax,
    essayMax,
    totalMax: roundScore(pgMax + essayMax),
  };
}

export function normalizePGChoice(raw: string): string {
  const cleaned = (raw ?? '').trim().toUpperCase();
  if (cleaned === 'A' || cleaned === 'B' || cleaned === 'C' || cleaned === 'D' || cleaned === 'E') {
    return cleaned;
  }
  return '';
}

export function scorePGQuestions(
  detectedAnswers: Array<{ number: number; answer: string; confidence?: 'high' | 'medium' | 'low' }>,
  pgQuestions: PGQuestionKey[],
): { results: PGResultItem[]; totalPGScore: number } {
  const detectedMap = new Map<number, { answer: string; confidence?: 'high' | 'medium' | 'low' }>();
  for (const item of detectedAnswers) {
    detectedMap.set(Number(item.number), {
      answer: normalizePGChoice(item.answer),
      confidence: item.confidence,
    });
  }

  const results: PGResultItem[] = pgQuestions.map((key) => {
    const found = detectedMap.get(key.number);
    const detected = found?.answer ?? '';
    const maxWeight = Math.max(0, Number(key.weight) || 0);
    const isCorrect = detected !== '' && detected === key.answer;
    const score = isCorrect ? roundScore(maxWeight) : 0;

    return {
      number: key.number,
      detectedAnswer: detected,
      correctAnswer: key.answer,
      isCorrect,
      score,
      maxWeight,
      confidence: found?.confidence ?? 'high',
    };
  });

  const totalPGScore = roundScore(results.reduce((sum, r) => sum + r.score, 0));
  return { results, totalPGScore };
}

export function clampEssayScore(rawScore: number, maxWeight: number): number {
  const safeMax = Math.max(0, Number(maxWeight) || 0);
  const safeVal = Number.isFinite(rawScore) ? rawScore : 0;
  return roundScore(Math.min(safeMax, Math.max(0, safeVal)));
}

export function recalculateStudentResult(
  pgResults: PGResultItem[],
  essayResults: EssayResultItem[],
  scannedAt: string,
  meta?: {
    imagePreviewDataUrl?: string;
    detectedSheetName?: string;
    detectedSheetNis?: string;
  },
): StudentScanResult {
  const pgScore = roundScore(pgResults.reduce((sum, r) => sum + r.score, 0));
  const essayScore = roundScore(essayResults.reduce((sum, r) => sum + r.score, 0));
  const maxPG = roundScore(pgResults.reduce((sum, r) => sum + r.maxWeight, 0));
  const maxEssay = roundScore(essayResults.reduce((sum, r) => sum + r.maxWeight, 0));

  return {
    scannedAt,
    imagePreviewDataUrl: meta?.imagePreviewDataUrl,
    detectedSheetName: meta?.detectedSheetName,
    detectedSheetNis: meta?.detectedSheetNis,
    pgResults,
    essayResults,
    pgScore,
    essayScore,
    totalScore: roundScore(pgScore + essayScore),
    maxTotalScore: roundScore(maxPG + maxEssay),
  };
}

export function parseBulkPGKeys(input: string, defaultWeight: number): PGQuestionKey[] {
  const tokens = input
    .toUpperCase()
    .replace(/\d+\s*[.:)\-]/g, ' ')
    .split(/[^A-E]+/)
    .join('')
    .split('')
    .filter((ch): ch is PGOption => VALID_PG_OPTIONS.has(ch as PGOption));

  const safeWeight = Math.max(0, Number(defaultWeight) || 0);
  return tokens.map((ans, index) => ({
    number: index + 1,
    answer: ans,
    weight: safeWeight,
  }));
}

export function updateEssayKeysCount(
  existing: EssayQuestionKey[],
  targetCount: number,
  defaultWeight = 10,
): EssayQuestionKey[] {
  const safeCount = Math.max(0, Math.min(30, Math.floor(targetCount)));
  const result: EssayQuestionKey[] = [];
  for (let i = 1; i <= safeCount; i++) {
    const prev = existing.find((e) => e.number === i);
    result.push(
      prev ?? {
        number: i,
        prompt: `Soal Essay ${i}`,
        rubric: '',
        weight: defaultWeight,
      },
    );
  }
  return result;
}

export function buildSpreadsheetHeaders(config: ExamConfig): string[] {
  const headers = [
    'No',
    'NIS',
    'Nama Siswa',
    'Kelas',
    'Status',
    'Skor PG',
    'Skor Essay',
    'Total Skor',
    'Skor Maks',
    'Nilai (0-100)',
    'Keterangan',
  ];

  for (const q of config.pgQuestions) {
    headers.push(`PG_${q.number} (${q.answer})`);
  }
  for (const e of config.essayQuestions) {
    headers.push(`Essay_${e.number} (Maks ${e.weight})`);
  }
  headers.push('Waktu Scan');
  return headers;
}

export function buildSpreadsheetRow(
  student: StudentRecord,
  index: number,
  config: ExamConfig,
): (string | number)[] {
  const { totalMax } = computeMaxScore(config);
  const res = student.result;

  if (!res) {
    const emptyPg = config.pgQuestions.map(() => '-');
    const emptyEssay = config.essayQuestions.map(() => '-');
    return [
      index + 1,
      student.nis,
      student.name,
      student.className,
      'Belum Scan',
      0,
      0,
      0,
      totalMax,
      0,
      'Belum Koreksi',
      ...emptyPg,
      ...emptyEssay,
      '-',
    ];
  }

  const normalized100 =
    res.maxTotalScore > 0 ? roundScore((res.totalScore / res.maxTotalScore) * 100) : 0;
  const passed = normalized100 >= config.passingGrade ? 'Tuntas' : 'Remedial';

  const pgCells = config.pgQuestions.map((q) => {
    const item = res.pgResults.find((r) => r.number === q.number);
    if (!item || !item.detectedAnswer) return '-';
    return `${item.detectedAnswer} (${item.isCorrect ? 'Benar' : 'Salah'})`;
  });

  const essayCells = config.essayQuestions.map((e) => {
    const item = res.essayResults.find((r) => r.number === e.number);
    return item ? item.score : 0;
  });

  return [
    index + 1,
    student.nis,
    student.name,
    student.className,
    'Selesai',
    res.pgScore,
    res.essayScore,
    res.totalScore,
    res.maxTotalScore,
    normalized100,
    passed,
    ...pgCells,
    ...essayCells,
    new Date(res.scannedAt).toLocaleString('id-ID'),
  ];
}

export function buildAllSpreadsheetRows(
  students: StudentRecord[],
  config: ExamConfig,
): (string | number)[][] {
  return students.map((student, idx) => buildSpreadsheetRow(student, idx, config));
}
